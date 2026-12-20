export const CHAIN_ID = 84532; // Base Sepolia
export const CHAIN_ID_HEX = '0x14a34';
export const RPC_URL = 'https://sepolia.base.org';
export const EXPLORER = 'https://sepolia.basescan.org';

export const VERIFIER = '0xD74E01F5D204C1A2C6Ac4526f81C04bD34ea37Bc';
export const TOKEN = '0xAf4659A99786CC3fdFf416A3DEeD21eb5aF17d0e';
export const MARKET = '0x38BbaFbd0220d412d1244B6707Ce62fFce3829Aa';

export const TOKEN_ABI = [
  'function faucet() external',
  'function approve(address spender, uint256 value) external returns (bool)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function balanceOf(address account) view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)',
];

const ATTESTATION_TUPLE =
  'tuple(address recipient,tuple(string url,string header,string method,string body) request,' +
  'tuple(string keyName,string parseType,string parsePath)[] reponseResolve,string data,' +
  'string attConditions,uint64 timestamp,string additionParams,' +
  'tuple(address attestorAddr,string url)[] attestors,bytes[] signatures)';

export const MARKET_ABI = [
  'function marketCount() view returns (uint256)',
  'function token() view returns (address)',
  'function primusVerifier() view returns (address)',
  'function createMarket(string repo, uint256 threshold, uint256 deadline, bytes32 nonceHash) returns (uint256)',
  'function bet(uint256 marketId, bool yes, uint256 amount) external',
  'function cancelMarket(uint256 marketId) external',
  `function resolve(uint256 marketId, ${ATTESTATION_TUPLE} att) external`,
  'function claim(uint256 marketId) external',
  'function claimRefund(uint256 marketId) external',
  'function previewPayout(uint256 marketId, address bettor) view returns (uint256)',
  'function claimed(uint256 marketId, address bettor) view returns (bool)',
  'function yesStake(uint256 marketId, address bettor) view returns (uint256)',
  'function noStake(uint256 marketId, address bettor) view returns (uint256)',
  'function getMarket(uint256 marketId) view returns (tuple(address creator,string repo,uint256 threshold,uint256 deadline,bytes32 nonceHash,uint256 yesPool,uint256 noPool,bool resolved,bool yesWon,bool cancelled,uint256 finalStars,address resolver,uint256 bountyPaid,uint256 distributable))',
  'event MarketCreated(uint256 indexed marketId, address indexed creator, string repo, uint256 threshold, uint256 deadline)',
  'event MarketResolved(uint256 indexed marketId, bool yesWon, uint256 finalStars, address indexed resolver, uint256 bounty)',
];
