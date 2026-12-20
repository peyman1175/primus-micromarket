'use strict';
/* MicroMarket Phase 2 tests. Run: npm install && node test/run-tests.js
   Uses a LOCAL test attestor key only. No real proof, no secrets, no mainnet. */
const fs = require('fs');
const path = require('path');
const solc = require('solc');
const { ethers } = require('ethers');
const ganache = require('ganache');

const ROOT = path.join(__dirname, '..');
let passed = 0, failed = 0;
function ok(cond, name) {
  if (cond) { passed++; console.log('  PASS', name); }
  else { failed++; console.log('  FAIL', name); }
}
async function expectRevert(promise, name) {
  try { await promise; ok(false, name + ' (did not revert)'); }
  catch (_) { ok(true, name); }
}

function compile(file) {
  const src = fs.readFileSync(path.join(ROOT, 'contracts', file), 'utf8');
  const input = {
    language: 'Solidity',
    sources: { [file]: { content: src } },
    settings: { evmVersion: 'paris', optimizer: { enabled: true, runs: 200 },
      outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object'] } } },
  };
  const out = JSON.parse(solc.compile(JSON.stringify(input)));
  const errors = (out.errors || []).filter(e => e.severity === 'error');
  if (errors.length) throw new Error(file + ': ' + errors.map(e => e.formattedMessage).join('\n'));
  const warnings = (out.errors || []).filter(e => e.severity === 'warning');
  warnings.forEach(w => console.log('  solc warning:', w.message));
  return out.contracts[file];
}

const ATT_CONDITIONS =
  '[{"op":"REVEAL_STRING","field":"$.full_name","reveal_id":"full_name"},' +
  '{"op":"REVEAL_STRING","field":"$.stargazers_count","reveal_id":"stargazers_count"}]';

function encodeAttestationHash(att) {
  const reqHash = ethers.utils.keccak256(ethers.utils.solidityPack(
    ['string', 'string', 'string', 'string'],
    [att.request.url, att.request.header, att.request.method, att.request.body]));
  let resp = '0x';
  for (const r of att.reponseResolve) {
    resp = ethers.utils.solidityPack(['bytes', 'string', 'string', 'string'],
      [resp, r.keyName, r.parseType, r.parsePath]);
  }
  const respHash = ethers.utils.keccak256(resp);
  return ethers.utils.keccak256(ethers.utils.solidityPack(
    ['address', 'bytes32', 'bytes32', 'string', 'string', 'uint64', 'string'],
    [att.recipient, reqHash, respHash, att.data, att.attConditions,
     att.timestamp, att.additionParams]));
}

function signAttestation(attestorWallet, att) {
  const sig = attestorWallet._signingKey().signDigest(encodeAttestationHash(att));
  att.signatures = [ethers.utils.joinSignature(sig)];
  return att;
}

async function main() {
  console.log('Compiling...');
  const verifierC = compile('PrimusZKTLS.sol')['PrimusZKTLS'];
  const mockC = compile('MockUSDC.sol')['MockUSDC'];
  const marketC = compile('MicroMarket.sol')['MicroMarket'];
  ok(true, 'all three contracts compile (solc ' + solc.version() + ')');

  const provider = new ethers.providers.Web3Provider(
    ganache.provider({ logging: { quiet: true } }));
  const [deployer, alice, bob, resolver] = [0, 1, 2, 3].map(i => provider.getSigner(i));
  const chainId = (await provider.getNetwork()).chainId;
  const attestor = ethers.Wallet.createRandom(); // local test key only

  async function deploy(compiled, signer, args) {
    const f = new ethers.ContractFactory(compiled.abi, compiled.evm.bytecode.object, signer);
    const c = await f.deploy(...args); await c.deployed(); return c;
  }
  const verifier = await deploy(verifierC, deployer, [attestor.address]);
  const token = await deploy(mockC, deployer, []);
  const market = await deploy(marketC, deployer, [token.address, verifier.address]);
  ok((await verifier.attestor()) === attestor.address, 'verifier attestor immutable set');

  const U = n => ethers.utils.parseUnits(String(n), 6);
  for (const s of [alice, bob, resolver]) await (await token.connect(s).faucet()).wait();
  ok((await token.balanceOf(await alice.getAddress())).eq(U(1000)), 'faucet mints 1000 mUSDC');

  async function now() { return (await provider.getBlock('latest')).timestamp; }
  async function increase(sec) {
    await provider.send('evm_increaseTime', [sec]);
    await provider.send('evm_mine', []);
  }

  function makeAtt({ marketId, nonce, recipient, stars, tsSec, repo = 'vercel/next.js',
                     parseType = '', url = null, nonceOverride = null }) {
    const additionParams = JSON.stringify({
      app: 'micromarket', version: 1, chainId,
      contract: market.address.toLowerCase(), marketId,
      nonce: nonceOverride || nonce,
    });
    return {
      recipient,
      request: { url: url || `https://api.github.com/repos/${repo}`,
                 header: '', method: 'GET', body: '' },
      reponseResolve: [
        { keyName: 'full_name', parseType, parsePath: '$.full_name' },
        { keyName: 'stargazers_count', parseType, parsePath: '$.stargazers_count' },
      ],
      data: JSON.stringify({ full_name: repo, stargazers_count: String(stars) }),
      attConditions: ATT_CONDITIONS,
      timestamp: tsSec * 1000,
      additionParams,
      attestors: [{ attestorAddr: attestor.address, url: 'https://primuslabs.xyz' }],
      signatures: [],
    };
  }

  // ---- Market 1: happy path YES wins ----
  console.log('Market 1: happy path');
  const nonce1 = ethers.utils.hexlify(ethers.utils.randomBytes(32));
  const nonceHash1 = ethers.utils.keccak256(nonce1);
  const deadline1 = (await now()) + 3600;
  await (await market.createMarket('vercel/next.js', 144050, deadline1, nonceHash1)).wait();
  await (await token.connect(alice).approve(market.address, U(100))).wait();
  await (await market.connect(alice).bet(1, true, U(100))).wait();
  await (await token.connect(bob).approve(market.address, U(50))).wait();
  await (await market.connect(bob).bet(1, false, U(50))).wait();
  ok((await market.getMarket(1)).yesPool.eq(U(100)), 'yes pool recorded');

  await expectRevert(
    market.connect(resolver).resolve(1, signAttestation(attestor, makeAtt({
      marketId: 1, nonce: nonce1, recipient: await resolver.getAddress(),
      stars: 144100, tsSec: deadline1 + 60 }))),
    'resolve before deadline reverts');

  await increase(3660);
  const resolverAddr = await resolver.getAddress();
  const ts1 = await now();

  await expectRevert(
    market.connect(resolver).resolve(1, signAttestation(attestor, makeAtt({
      marketId: 1, nonce: nonce1, recipient: await alice.getAddress(),
      stars: 144100, tsSec: ts1 }))),
    'recipient != resolver reverts (anti front-run)');
  await expectRevert(
    market.connect(resolver).resolve(1, signAttestation(attestor, makeAtt({
      marketId: 1, nonce: nonce1, recipient: resolverAddr, stars: 144100,
      tsSec: ts1, nonceOverride: ethers.utils.hexlify(ethers.utils.randomBytes(32)) }))),
    'wrong nonce reverts');
  await expectRevert(
    market.connect(resolver).resolve(1, signAttestation(attestor, makeAtt({
      marketId: 1, nonce: nonce1, recipient: resolverAddr, stars: 144100,
      tsSec: deadline1 - 10 }))),
    'proof timestamp before deadline reverts');
  await expectRevert(
    market.connect(resolver).resolve(1, signAttestation(attestor, makeAtt({
      marketId: 1, nonce: nonce1, recipient: resolverAddr, stars: 144100,
      tsSec: ts1, url: 'https://api.github.com/repos/vercel/other' }))),
    'wrong URL reverts');
  const badSigner = ethers.Wallet.createRandom();
  await expectRevert(
    market.connect(resolver).resolve(1, signAttestation(badSigner, makeAtt({
      marketId: 1, nonce: nonce1, recipient: resolverAddr, stars: 144100, tsSec: ts1 }))),
    'non-attestor signature reverts');

  const resolverBefore = await token.balanceOf(resolverAddr);
  const goodAtt = signAttestation(attestor, makeAtt({
    marketId: 1, nonce: nonce1, recipient: resolverAddr, stars: 144100, tsSec: ts1 }));
  await (await market.connect(resolver).resolve(1, goodAtt)).wait();
  const m1 = await market.getMarket(1);
  ok(m1.resolved && m1.yesWon && m1.finalStars.eq(144100), 'resolved YES with 144100 stars');
  const bounty = (await token.balanceOf(resolverAddr)).sub(resolverBefore);
  ok(bounty.eq(U('1.5')), 'resolver bounty is 1% of 150 = 1.5 mUSDC');

  await expectRevert(market.connect(resolver).resolve(1, goodAtt),
    'replay / double resolve reverts');

  const aliceBefore = await token.balanceOf(await alice.getAddress());
  await (await market.connect(alice).claim(1)).wait();
  const aliceGot = (await token.balanceOf(await alice.getAddress())).sub(aliceBefore);
  ok(aliceGot.eq(U('148.5')), 'winner claims pool minus bounty = 148.5');
  await expectRevert(market.connect(alice).claim(1), 'double claim reverts');
  await expectRevert(market.connect(bob).claim(1), 'loser claim reverts');

  // ---- Market 2: everyone bet NO, YES wins -> pro-rata reclaim ----
  console.log('Market 2: zero winning pool');
  const nonce2 = ethers.utils.hexlify(ethers.utils.randomBytes(32));
  const deadline2 = (await now()) + 600;
  await (await market.createMarket('vercel/next.js', 100, deadline2,
    ethers.utils.keccak256(nonce2))).wait();
  await (await token.connect(bob).approve(market.address, U(40))).wait();
  await (await market.connect(bob).bet(2, false, U(40))).wait();
  await increase(660);
  await (await market.connect(resolver).resolve(2, signAttestation(attestor, makeAtt({
    marketId: 2, nonce: nonce2, recipient: resolverAddr, stars: 144100,
    tsSec: await now(), parseType: 'json' })))).wait();
  ok(true, 'parseType "json" also accepted');
  const bobBefore = await token.balanceOf(await bob.getAddress());
  await (await market.connect(bob).claim(2)).wait();
  const bobGot = (await token.balanceOf(await bob.getAddress())).sub(bobBefore);
  ok(bobGot.eq(U('39.6')), 'zero-winning-pool reclaim = stake minus 1% bounty share');

  // ---- Market 3: cancel + refund ----
  console.log('Market 3: cancel and refund');
  const nonce3 = ethers.utils.hexlify(ethers.utils.randomBytes(32));
  await (await market.createMarket('facebook/react', 200000, (await now()) + 600,
    ethers.utils.keccak256(nonce3))).wait();
  await (await token.connect(alice).approve(market.address, U(10))).wait();
  await (await market.connect(alice).bet(3, true, U(10))).wait();
  await expectRevert(market.cancelMarket(3),
    'cancel after stakes placed reverts (creator cannot dodge)');
  const nonce3b = ethers.utils.hexlify(ethers.utils.randomBytes(32));
  await (await market.createMarket('facebook/react', 200000, (await now()) + 600,
    ethers.utils.keccak256(nonce3b))).wait(); // market id 4: empty
  await (await market.cancelMarket(4)).wait();
  ok(true, 'cancel of empty market before deadline works');

  // ---- Market 4: never resolved -> refund after 7 days ----
  console.log('Market 4: unresolved refund');
  const nonce4 = ethers.utils.hexlify(ethers.utils.randomBytes(32));
  const deadline4 = (await now()) + 600;
  await (await market.createMarket('facebook/react', 200000, deadline4,
    ethers.utils.keccak256(nonce4))).wait();
  await (await token.connect(bob).approve(market.address, U(25))).wait();
  await (await market.connect(bob).bet(5, false, U(25))).wait();
  await expectRevert(market.connect(bob).claimRefund(5), 'early refund reverts');
  await increase(600 + 7 * 24 * 3600 + 10);
  const bobB4 = await token.balanceOf(await bob.getAddress());
  await (await market.connect(bob).claimRefund(5)).wait();
  ok((await token.balanceOf(await bob.getAddress())).sub(bobB4).eq(U(25)),
    'unresolved market refunds full stake after 7 days');

  // ---- Input validation ----
  console.log('Validation');
  await expectRevert(market.createMarket('noslash', 1, (await now()) + 600, nonceHash1),
    'repo without slash reverts');
  await expectRevert(market.createMarket('a/b', 0, (await now()) + 600, nonceHash1),
    'zero threshold reverts');
  await expectRevert(market.createMarket('a/b', 1, (await now()) - 10, nonceHash1),
    'past deadline reverts');
  const nonceV = ethers.utils.hexlify(ethers.utils.randomBytes(32));
  await expectRevert(market.createMarket('a/b', 1, (await now()) * 1000,
    ethers.utils.keccak256(nonceV)), 'millisecond deadline reverts (too far)');
  await expectRevert(market.createMarket('a/b', 1, (await now()) + 600, nonceHash1),
    'reused nonceHash reverts');

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });
