// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @title MicroMarket — small parimutuel YES/NO markets on GitHub star
///        counts, settled by a Primus zkTLS attestation verified on-chain.
///
/// Question per market: "Will <owner/repo> have at least <threshold>
/// stargazers when the deadline passes?" YES wins if the attested star
/// count (proof generated in the window [deadline, deadline + 1 hour])
/// is >= threshold.
///
/// Trust model (stated honestly, do not overclaim):
/// - The Primus verifier checks ONLY the attestor signature. Every other
///   check (URL, recipient, timestamp, data format, market binding) is
///   done here, in this contract.
/// - You still trust the Primus attestor node and GitHub's API response.
///   This is NOT "oracle-less" or "trustless".
/// - The star count is the count at proof time inside the 1-hour window
///   after the deadline, not the exact count at the deadline second.
///   Stars can be added/removed; the window is kept short on purpose.
/// - A secret nonce (only its keccak256 hash is on-chain) binds the proof
///   to one market. Without it, anyone with their own Primus app could
///   mint a valid attestation with any additionParams, because the
///   Primus appId is not part of the signed attestation. The backend
///   holds the nonce and must only request a proof after the deadline,
///   with recipient = the resolver who will submit it.
///
/// Self-contained for Remix: structs/interface duplicated from
/// PrimusZKTLS.sol on purpose so each file compiles alone.

// ---- Primus types (exact field names, incl. the `reponseResolve` typo) ----
struct Attestation {
    address recipient;
    AttNetworkRequest request;
    AttNetworkResponseResolve[] reponseResolve;
    string data;
    string attConditions;
    uint64 timestamp; // milliseconds
    string additionParams;
    Attestor[] attestors; // not signature-covered; ignored here
    bytes[] signatures;
}

struct AttNetworkRequest {
    string url;
    string header;
    string method;
    string body;
}

struct AttNetworkResponseResolve {
    string keyName;
    string parseType;
    string parsePath;
}

struct Attestor {
    address attestorAddr;
    string url;
}

interface IPrimusZKTLS {
    function verifyAttestation(Attestation calldata attestation) external view;
    function encodeAttestation(Attestation calldata attestation)
        external
        pure
        returns (bytes32);
}

interface IERC20 {
    function transfer(address to, uint256 value) external returns (bool);
    function transferFrom(address from, address to, uint256 value)
        external
        returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

contract MicroMarket {
    IERC20 public immutable token;
    IPrimusZKTLS public immutable primusVerifier;

    /// @notice Resolver bounty: 1% of the total pool.
    uint256 public constant BOUNTY_BPS = 100; // 100 / 10_000 = 1%
    /// @notice Proof must be generated within this window after deadline.
    uint256 public constant PROOF_WINDOW = 1 hours;
    /// @notice If nobody resolves within this long after the deadline,
    ///         bettors can refund their full stake.
    uint256 public constant RESOLVE_DEADLINE = 7 days;
    /// @notice Tolerated clock skew for proof timestamp vs block time.
    uint256 public constant MAX_CLOCK_SKEW = 5 minutes;

    // Exact attConditions string observed in the Phase 1 attestation.
    string internal constant EXPECTED_ATT_CONDITIONS =
        '[{"op":"REVEAL_STRING","field":"$.full_name","reveal_id":"full_name"},'
        '{"op":"REVEAL_STRING","field":"$.stargazers_count","reveal_id":"stargazers_count"}]';

    struct Market {
        address creator;
        string repo; // "owner/repo"
        uint256 threshold;
        uint256 deadline; // unix seconds
        bytes32 nonceHash; // keccak256(raw 32-byte nonce)
        uint256 yesPool;
        uint256 noPool;
        bool resolved;
        bool yesWon;
        bool cancelled;
        uint256 finalStars;
        address resolver;
        uint256 bountyPaid;
        uint256 distributable; // pool minus bounty, set at resolution
    }

    uint256 public marketCount;
    mapping(uint256 => Market) internal markets;
    mapping(uint256 => mapping(address => uint256)) public yesStake;
    mapping(uint256 => mapping(address => uint256)) public noStake;
    mapping(uint256 => mapping(address => bool)) public claimed;
    /// @notice Attestation digests already consumed (anti-replay).
    mapping(bytes32 => bool) public usedAttestations;
    /// @notice nonceHashes already bound to a market (a nonce is revealed
    ///         in calldata at resolve, so it must never be reused).
    mapping(bytes32 => bool) public usedNonceHashes;

    uint256 private _lock = 1;

    event MarketCreated(
        uint256 indexed marketId,
        address indexed creator,
        string repo,
        uint256 threshold,
        uint256 deadline
    );
    event BetPlaced(
        uint256 indexed marketId,
        address indexed bettor,
        bool yes,
        uint256 amount
    );
    event MarketResolved(
        uint256 indexed marketId,
        bool yesWon,
        uint256 finalStars,
        address indexed resolver,
        uint256 bounty
    );
    event MarketCancelled(uint256 indexed marketId);
    event Claimed(uint256 indexed marketId, address indexed bettor, uint256 amount);
    event Refunded(uint256 indexed marketId, address indexed bettor, uint256 amount);

    modifier nonReentrant() {
        require(_lock == 1, "reentrant");
        _lock = 2;
        _;
        _lock = 1;
    }

    constructor(address token_, address primusVerifier_) {
        require(token_ != address(0), "token is zero");
        require(primusVerifier_ != address(0), "verifier is zero");
        token = IERC20(token_);
        primusVerifier = IPrimusZKTLS(primusVerifier_);
    }

    // ------------------------------------------------------------------
    // Market creation
    // ------------------------------------------------------------------

    /// @param repo "owner/repo", e.g. "vercel/next.js"
    /// @param threshold YES wins if attested stars >= threshold
    /// @param deadline unix seconds; betting closes at deadline
    /// @param nonceHash keccak256 of the raw 32-byte secret nonce.
    ///        Generate the nonce off-chain, keep it secret in the backend,
    ///        and put the nonce itself into additionParams at resolve time.
    /// @dev The marketId is marketCount + 1 and is predictable before the
    ///      transaction; the backend needs it for additionParams. If
    ///      another market is created first, the id shifts — the frontend
    ///      must read the real id from the MarketCreated event and the
    ///      backend must use that id (the nonce still binds the proof).
    function createMarket(
        string calldata repo,
        uint256 threshold,
        uint256 deadline,
        bytes32 nonceHash
    ) external returns (uint256 marketId) {
        _validateRepo(repo);
        require(threshold > 0, "threshold is zero");
        require(deadline > block.timestamp, "deadline in past");
        // Cap catches a pasted millisecond timestamp (year ~33658),
        // which would lock stakes effectively forever.
        require(deadline <= block.timestamp + 365 days, "deadline too far");
        require(nonceHash != bytes32(0), "nonceHash is zero");
        require(!usedNonceHashes[nonceHash], "nonceHash reused");
        usedNonceHashes[nonceHash] = true;

        marketId = ++marketCount;
        Market storage m = markets[marketId];
        m.creator = msg.sender;
        m.repo = repo;
        m.threshold = threshold;
        m.deadline = deadline;
        m.nonceHash = nonceHash;

        emit MarketCreated(marketId, msg.sender, repo, threshold, deadline);
    }

    /// @notice Creator may cancel only before the deadline AND only while
    ///         no stake has been placed (e.g. typo in repo). Once anyone
    ///         has bet, the creator cannot cancel to dodge the outcome.
    ///         Honest limit: resolution still needs the backend holding
    ///         the secret nonce; if it never resolves, stakes refund in
    ///         full after 7 days (see SECURITY-REVIEW).
    function cancelMarket(uint256 marketId) external {
        Market storage m = markets[marketId];
        require(m.creator != address(0), "no such market");
        require(msg.sender == m.creator, "only creator");
        require(!m.resolved && !m.cancelled, "already final");
        require(block.timestamp < m.deadline, "too late to cancel");
        require(m.yesPool + m.noPool == 0, "stakes placed, cannot cancel");
        m.cancelled = true;
        emit MarketCancelled(marketId);
    }

    // ------------------------------------------------------------------
    // Betting
    // ------------------------------------------------------------------

    function bet(uint256 marketId, bool yes, uint256 amount) external nonReentrant {
        Market storage m = markets[marketId];
        require(m.creator != address(0), "no such market");
        require(!m.cancelled && !m.resolved, "market closed");
        require(block.timestamp < m.deadline, "betting closed");
        require(amount > 0, "amount is zero");

        if (yes) {
            yesStake[marketId][msg.sender] += amount;
            m.yesPool += amount;
        } else {
            noStake[marketId][msg.sender] += amount;
            m.noPool += amount;
        }
        require(
            token.transferFrom(msg.sender, address(this), amount),
            "transfer failed"
        );
        emit BetPlaced(marketId, msg.sender, yes, amount);
    }

    // ------------------------------------------------------------------
    // Resolution with a Primus attestation
    // ------------------------------------------------------------------

    /// @notice Resolve a market. Caller must be the attestation recipient
    ///         (anti front-running: a copied proof cannot steal the bounty
    ///         because recipient is inside the signed hash).
    function resolve(uint256 marketId, Attestation calldata att)
        external
        nonReentrant
    {
        Market storage m = markets[marketId];
        require(m.creator != address(0), "no such market");
        require(!m.resolved && !m.cancelled, "already final");
        require(block.timestamp >= m.deadline, "deadline not reached");
        require(
            block.timestamp <= m.deadline + RESOLVE_DEADLINE,
            "resolve window passed; refunds open"
        );

        uint256 stars = _validateAttestation(marketId, m, att);

        bytes32 digest = primusVerifier.encodeAttestation(att);
        require(!usedAttestations[digest], "attestation already used");
        usedAttestations[digest] = true;

        // Signature check last-but-one: reverts on invalid signature.
        primusVerifier.verifyAttestation(att);

        uint256 totalPool = m.yesPool + m.noPool;
        uint256 bounty = (totalPool * BOUNTY_BPS) / 10_000;

        m.resolved = true;
        m.finalStars = stars;
        m.yesWon = stars >= m.threshold;
        m.resolver = msg.sender;
        m.bountyPaid = bounty;
        m.distributable = totalPool - bounty;

        if (bounty > 0) {
            require(token.transfer(msg.sender, bounty), "bounty transfer failed");
        }
        emit MarketResolved(marketId, m.yesWon, stars, msg.sender, bounty);
    }

    /// @dev Every check the Primus verifier does NOT do. Returns star count.
    function _validateAttestation(
        uint256 marketId,
        Market storage m,
        Attestation calldata att
    ) internal view returns (uint256 stars) {
        // 1. Recipient binding: proof was minted for this resolver.
        require(att.recipient == msg.sender, "recipient != resolver");
        require(att.recipient != address(0), "recipient is zero");

        _checkRequest(m, att);
        _checkResolves(att);

        // 4. Exact attConditions.
        require(_eq(att.attConditions, EXPECTED_ATT_CONDITIONS), "wrong attConditions");

        // 5. Timestamp: milliseconds; proof generated inside
        //    [deadline, deadline + PROOF_WINDOW], not from the future.
        uint256 tsSec = uint256(att.timestamp) / 1000;
        require(tsSec >= m.deadline, "proof before deadline");
        require(tsSec <= m.deadline + PROOF_WINDOW, "proof too late");
        require(tsSec <= block.timestamp + MAX_CLOCK_SKEW, "proof from future");

        // 6. additionParams binding: app, chainId, this contract,
        //    marketId, and the secret nonce (hash checked on-chain).
        _validateAdditionParams(marketId, m, att.additionParams);

        // 7. Parse data: {"full_name":"<repo>","stargazers_count":"<digits>"}
        //    Stars are a JSON string in the real attestation, not a number.
        stars = _parseStars(att.data, m.repo);
    }


    function _checkRequest(Market storage m, Attestation calldata att) internal view {
        // Exact request: GitHub API for this repo, GET, empty body.
        // Header is not checked: Phase 1 showed it returns empty even
        // though headers were sent, and it is inside the signed hash.
        string memory expectedUrl =
            string.concat("https://api.github.com/repos/", m.repo);
        require(_eq(att.request.url, expectedUrl), "wrong url");
        require(_eq(att.request.method, "GET"), "wrong method");
        require(bytes(att.request.body).length == 0, "body not empty");
    }

    function _checkResolves(Attestation calldata att) internal pure {
        // Exact response extraction paths. parseType was "" in the real
        // Phase 1 attestation even though "json" was requested; accept
        // both, nothing else.
        require(att.reponseResolve.length == 2, "reponseResolve length");
        require(_eq(att.reponseResolve[0].keyName, "full_name"), "resolve[0] key");
        require(_eq(att.reponseResolve[0].parsePath, "$.full_name"), "resolve[0] path");
        require(_eq(att.reponseResolve[1].keyName, "stargazers_count"), "resolve[1] key");
        require(
            _eq(att.reponseResolve[1].parsePath, "$.stargazers_count"),
            "resolve[1] path"
        );
        for (uint256 i = 0; i < 2; i++) {
            string calldata pt = att.reponseResolve[i].parseType;
            require(bytes(pt).length == 0 || _eq(pt, "json"), "unexpected parseType");
        }
    }

    function _validateAdditionParams(
        uint256 marketId,
        Market storage m,
        string calldata params
    ) internal view {
        bytes memory p = bytes(params);
        require(_contains(p, bytes('"app":"micromarket"')), "params: app");
        // Trailing comma prevents chainId 8453 (Base mainnet) matching
        // inside 84532 (Base Sepolia): cross-chain replay guard. The
        // backend string always has contract after chainId, so the
        // comma is present (see scripts/market-params.js).
        bytes memory frag = bytes(
            string.concat('"chainId":', _uintToString(block.chainid), ",")
        );
        require(_contains(p, frag), "params: chainId");
        frag = bytes(
            string.concat('"contract":"', _addressToHex(address(this)), '"')
        );
        require(_contains(p, frag), "params: contract");
        // Trailing comma prevents marketId 1 matching marketId 12.
        frag = bytes(
            string.concat('"marketId":', _uintToString(marketId), ",")
        );
        bytes memory fragEnd = bytes(
            string.concat('"marketId":', _uintToString(marketId), "}")
        );
        require(_contains(p, frag) || _contains(p, fragEnd), "params: marketId");

        // Extract the 64-hex-char nonce and check its hash.
        bytes32 nonce = _extractNonce(p);
        require(keccak256(abi.encodePacked(nonce)) == m.nonceHash, "params: nonce");
    }

    function _extractNonce(bytes memory p) internal pure returns (bytes32) {
        bytes memory marker = bytes('"nonce":"0x');
        int256 idx = _indexOf(p, marker);
        require(idx >= 0, "params: nonce missing");
        uint256 start = uint256(idx) + marker.length;
        require(start + 64 <= p.length, "params: nonce short");
        uint256 value = 0;
        for (uint256 i = 0; i < 64; i++) {
            uint8 c = uint8(p[start + i]);
            uint256 digit;
            if (c >= 48 && c <= 57) digit = c - 48; // 0-9
            else if (c >= 97 && c <= 102) digit = c - 87; // a-f
            else if (c >= 65 && c <= 70) digit = c - 55; // A-F
            else revert("params: nonce not hex");
            value = (value << 4) | digit;
        }
        // The character after the nonce must close the JSON string, so a
        // longer hex string cannot smuggle a different nonce.
        require(start + 64 < p.length && p[start + 64] == '"', "params: nonce end");
        return bytes32(value);
    }

    function _parseStars(string calldata data, string storage repo)
        internal
        pure
        returns (uint256 stars)
    {
        bytes memory d = bytes(data);
        bytes memory prefix = bytes(
            string.concat('{"full_name":"', repo, '","stargazers_count":"')
        );
        require(d.length > prefix.length + 2, "data too short");
        for (uint256 i = 0; i < prefix.length; i++) {
            require(d[i] == prefix[i], "data prefix mismatch");
        }
        // Must end exactly with "}
        require(d[d.length - 2] == '"' && d[d.length - 1] == "}", "data suffix");

        uint256 digitCount = d.length - prefix.length - 2;
        require(digitCount >= 1 && digitCount <= 18, "stars digit count");
        for (uint256 i = 0; i < digitCount; i++) {
            uint8 c = uint8(d[prefix.length + i]);
            require(c >= 48 && c <= 57, "stars not digits");
            stars = stars * 10 + (c - 48);
        }
        // No leading zeros (except the value 0 itself): keeps the encoding
        // canonical so the same count cannot be represented two ways.
        if (digitCount > 1) {
            require(d[prefix.length] != "0", "stars leading zero");
        }
    }

    // ------------------------------------------------------------------
    // Claims and refunds
    // ------------------------------------------------------------------

    /// @notice Claim winnings after resolution.
    ///         Normal case: winners split (pool - 1% bounty) pro-rata.
    ///         Edge case: if the winning side has zero stake (everyone bet
    ///         on the losing side), there is nobody to pay winnings to, so
    ///         every bettor reclaims their stake pro-rata from the
    ///         distributable amount (i.e. stake minus their share of the
    ///         resolver bounty). Funds are never locked.
    function claim(uint256 marketId) external nonReentrant {
        Market storage m = markets[marketId];
        require(m.resolved, "not resolved");
        require(!claimed[marketId][msg.sender], "already claimed");
        claimed[marketId][msg.sender] = true;

        uint256 winningPool = m.yesWon ? m.yesPool : m.noPool;
        uint256 payout;
        if (winningPool > 0) {
            uint256 stake =
                m.yesWon ? yesStake[marketId][msg.sender] : noStake[marketId][msg.sender];
            require(stake > 0, "no winning stake");
            payout = (stake * m.distributable) / winningPool;
        } else {
            uint256 stake =
                yesStake[marketId][msg.sender] + noStake[marketId][msg.sender];
            uint256 totalPool = m.yesPool + m.noPool;
            require(stake > 0 && totalPool > 0, "no stake");
            payout = (stake * m.distributable) / totalPool;
        }
        require(payout > 0, "nothing to claim");
        require(token.transfer(msg.sender, payout), "claim transfer failed");
        emit Claimed(marketId, msg.sender, payout);
    }

    /// @notice Full-stake refund when the market was cancelled before the
    ///         deadline, or when nobody resolved it within
    ///         RESOLVE_DEADLINE after the deadline.
    function claimRefund(uint256 marketId) external nonReentrant {
        Market storage m = markets[marketId];
        require(m.creator != address(0), "no such market");
        require(!m.resolved, "already resolved; use claim");
        require(
            m.cancelled || block.timestamp > m.deadline + RESOLVE_DEADLINE,
            "refund not open"
        );
        require(!claimed[marketId][msg.sender], "already claimed");
        claimed[marketId][msg.sender] = true;

        uint256 stake = yesStake[marketId][msg.sender] + noStake[marketId][msg.sender];
        require(stake > 0, "no stake");
        require(token.transfer(msg.sender, stake), "refund transfer failed");
        emit Refunded(marketId, msg.sender, stake);
    }

    // ------------------------------------------------------------------
    // Views for the frontend / Proof Inspector
    // ------------------------------------------------------------------

    function getMarket(uint256 marketId) external view returns (Market memory) {
        return markets[marketId];
    }

    function previewPayout(uint256 marketId, address bettor)
        external
        view
        returns (uint256)
    {
        Market storage m = markets[marketId];
        if (!m.resolved || claimed[marketId][bettor]) return 0;
        uint256 winningPool = m.yesWon ? m.yesPool : m.noPool;
        if (winningPool > 0) {
            uint256 winStake = m.yesWon ? yesStake[marketId][bettor] : noStake[marketId][bettor];
            return (winStake * m.distributable) / winningPool;
        }
        uint256 totalPool = m.yesPool + m.noPool;
        if (totalPool == 0) return 0;
        uint256 stake = yesStake[marketId][bettor] + noStake[marketId][bettor];
        return (stake * m.distributable) / totalPool;
    }

    // ------------------------------------------------------------------
    // String helpers
    // ------------------------------------------------------------------

    function _validateRepo(string calldata repo) internal pure {
        bytes memory r = bytes(repo);
        require(r.length >= 3 && r.length <= 100, "repo length");
        uint256 slashes = 0;
        for (uint256 i = 0; i < r.length; i++) {
            uint8 c = uint8(r[i]);
            bool ok = (c >= 48 && c <= 57) // 0-9
                || (c >= 65 && c <= 90) // A-Z
                || (c >= 97 && c <= 122) // a-z
                || c == 45 // -
                || c == 95 // _
                || c == 46 // .
                || c == 47; // /
            require(ok, "repo bad char");
            if (c == 47) {
                slashes++;
                require(i > 0 && i < r.length - 1, "repo slash position");
            }
        }
        require(slashes == 1, "repo needs exactly one slash");
        require(r[0] != "." && r[r.length - 1] != ".", "repo dot edge");
    }

    function _eq(string memory a, string memory b) internal pure returns (bool) {
        return keccak256(bytes(a)) == keccak256(bytes(b));
    }

    function _indexOf(bytes memory haystack, bytes memory needle)
        internal
        pure
        returns (int256)
    {
        if (needle.length == 0 || haystack.length < needle.length) return -1;
        for (uint256 i = 0; i + needle.length <= haystack.length; i++) {
            bool match_ = true;
            for (uint256 j = 0; j < needle.length; j++) {
                if (haystack[i + j] != needle[j]) {
                    match_ = false;
                    break;
                }
            }
            if (match_) return int256(i);
        }
        return -1;
    }

    function _contains(bytes memory haystack, bytes memory needle)
        internal
        pure
        returns (bool)
    {
        return _indexOf(haystack, needle) >= 0;
    }

    function _uintToString(uint256 value) internal pure returns (string memory) {
        if (value == 0) return "0";
        uint256 temp = value;
        uint256 digits = 0;
        while (temp > 0) {
            digits++;
            temp /= 10;
        }
        bytes memory buffer = new bytes(digits);
        while (value > 0) {
            digits--;
            buffer[digits] = bytes1(uint8(48 + (value % 10)));
            value /= 10;
        }
        return string(buffer);
    }

    /// @dev Lowercase 0x-prefixed hex. The backend must put the contract
    ///      address in additionParams in exactly this format.
    function _addressToHex(address account) internal pure returns (string memory) {
        bytes memory alphabet = "0123456789abcdef";
        bytes memory out = new bytes(42);
        out[0] = "0";
        out[1] = "x";
        uint256 value = uint256(uint160(account));
        for (uint256 i = 41; i >= 2; i--) {
            out[i] = alphabet[value & 0xf];
            value >>= 4;
            if (i == 2) break;
        }
        return string(out);
    }
}
