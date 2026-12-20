// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @title PrimusZKTLS (MicroMarket deployment)
/// @notice Verification logic (encodeAttestation / encodeRequest /
///         encodeResponse / ecrecover check) is copied exactly from the
///         official Primus contract:
///         https://github.com/primus-labs/zktls-contracts
///         (npm: @primuslabs/zktls-contracts@0.1.0, src/PrimusZKTLS.sol)
///
///         ONE deliberate deviation from upstream, for safety:
///         upstream is OwnableUpgradeable and `initialize(owner)` registers
///         the OWNER as a default attestor. If the deployer forgets to
///         remove that entry before renouncing, the deployer can forge
///         attestations forever. This deployment instead takes the single
///         production Primus attestor as an immutable constructor argument.
///         There is no owner, no upgrade path, and no way to add or remove
///         attestors after deployment — stronger than deploy+renounce.
///
///         Production attestor (observed in the Phase 1 attestation and in
///         the Core SDK 0.3.9 local verification constant):
///         0x5Ed3176045F68617B0958a61ac1868875C98C14d
///
/// @dev NOTE: verifyAttestation checks ONLY the attestor signature over the
///      attestation contents. It does NOT check the URL, recipient,
///      timestamp, or data semantics. The consuming contract (MicroMarket)
///      must check all of those itself.

struct Attestation {
    address recipient;
    AttNetworkRequest request;
    AttNetworkResponseResolve[] reponseResolve; // Primus typo, keep exact
    string data;
    string attConditions;
    uint64 timestamp; // milliseconds since epoch (observed in Phase 1)
    string additionParams;
    Attestor[] attestors; // NOT covered by the signature hash; do not trust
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

contract PrimusZKTLS is IPrimusZKTLS {
    /// @notice The only attestor whose signatures are accepted. Immutable.
    address public immutable attestor;

    event VerifierDeployed(address indexed attestor);

    constructor(address attestor_) {
        require(attestor_ != address(0), "attestor is zero");
        attestor = attestor_;
        emit VerifierDeployed(attestor_);
    }

    /// @notice Reverts unless attestation carries exactly one valid
    ///         signature from the immutable Primus attestor.
    function verifyAttestation(Attestation calldata attestation) external view {
        require(attestation.signatures.length == 1, "Invalid signature length");
        bytes memory signature = attestation.signatures[0];
        require(signature.length == 65, "Invalid signature length");
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly {
            r := mload(add(signature, 0x20))
            s := mload(add(signature, 0x40))
            v := byte(0, mload(add(signature, 0x60)))
        }
        require(v == 27 || v == 28, "Invalid signature v value");
        // Reject malleable (high-s) signatures. Upstream does not check
        // this; the digest is recorded by MicroMarket, so malleability
        // could otherwise mint a second "different" signature for the
        // same attestation. The digest itself is what MicroMarket marks
        // used, so this is defence in depth, not a behaviour change for
        // honest Primus signatures (which are low-s).
        require(
            uint256(s) <=
                0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0,
            "Invalid signature s value"
        );
        address signer = ecrecover(encodeAttestation(attestation), v, r, s);
        require(signer != address(0) && signer == attestor, "Invalid signature");
    }

    /// @notice Exact copy of upstream encodeAttestation.
    /// @dev Covers recipient, request, reponseResolve, data, attConditions,
    ///      timestamp and additionParams. Does NOT cover `attestors`.
    function encodeAttestation(Attestation calldata attestation)
        public
        pure
        returns (bytes32)
    {
        bytes memory encodeData = abi.encodePacked(
            attestation.recipient,
            encodeRequest(attestation.request),
            encodeResponse(attestation.reponseResolve),
            attestation.data,
            attestation.attConditions,
            attestation.timestamp,
            attestation.additionParams
        );
        return keccak256(encodeData);
    }

    /// @notice Exact copy of upstream encodeRequest.
    function encodeRequest(AttNetworkRequest calldata request)
        public
        pure
        returns (bytes32)
    {
        bytes memory encodeData = abi.encodePacked(
            request.url,
            request.header,
            request.method,
            request.body
        );
        return keccak256(encodeData);
    }

    /// @notice Exact copy of upstream encodeResponse.
    function encodeResponse(AttNetworkResponseResolve[] calldata reponse)
        public
        pure
        returns (bytes32)
    {
        bytes memory encodeData;
        for (uint256 i = 0; i < reponse.length; i++) {
            encodeData = abi.encodePacked(
                encodeData,
                reponse[i].keyName,
                reponse[i].parseType,
                reponse[i].parsePath
            );
        }
        return keccak256(encodeData);
    }
}
