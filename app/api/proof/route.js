import { NextResponse } from 'next/server';
import { ethers } from 'ethers';
import { openNonce } from '../../../lib/nonceCrypto';
import { CHAIN_ID, MARKET, MARKET_ABI } from '../../../lib/config';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 180; // proof generation can take ~15-120s

// POST { marketId, resolver, blob }
// Generates ONE Primus zkTLS attestation for the market's GitHub repo,
// bound to: recipient = resolver, additionParams = exact JSON with
// chainId 84532, contract, marketId and the secret nonce.
// Secrets come only from server env. No GitHub token / secret header is
// sent (headers would become public on-chain at resolve).
export async function POST(req) {
  try {
    const { marketId, resolver, blob } = await req.json();
    const id = Number(marketId);
    if (!Number.isInteger(id) || id <= 0) throw new Error('bad marketId');
    if (!ethers.isAddress(resolver)) throw new Error('bad resolver address');

    const appId = (process.env.PRIMUS_APP_ID || '').trim();
    const appSecret = (process.env.PRIMUS_APP_SECRET || '').trim();
    if (!appId || appId.startsWith('YOUR_') || !appSecret || appSecret.startsWith('YOUR_')) {
      throw new Error('PRIMUS_APP_ID / PRIMUS_APP_SECRET not set in server env');
    }

    // Read the market on-chain; never trust client-supplied repo/deadline.
    const rpc = process.env.BASE_SEPOLIA_RPC || 'https://sepolia.base.org';
    const provider = new ethers.JsonRpcProvider(rpc, CHAIN_ID);
    const market = new ethers.Contract(MARKET, MARKET_ABI, provider);
    const m = await market.getMarket(id);
    if (m.creator === ethers.ZeroAddress) throw new Error('no such market');
    if (m.resolved || m.cancelled) throw new Error('market already final');

    const nowSec = Math.floor(Date.now() / 1000);
    const deadline = Number(m.deadline);
    if (nowSec < deadline) throw new Error('deadline not reached yet');
    if (nowSec > deadline + 3600) throw new Error('proof window (deadline + 1h) passed');

    const nonce = openNonce(blob);
    if (ethers.keccak256(nonce) !== m.nonceHash) {
      throw new Error('nonce blob does not match on-chain nonceHash');
    }

    // Exact additionParams format the contract checks (key order matters:
    // chainId and marketId are each followed by a comma; contract and
    // nonce are lowercase hex strings).
    const additionParams = JSON.stringify({
      app: 'micromarket',
      version: 1,
      chainId: CHAIN_ID,
      contract: MARKET.toLowerCase(),
      marketId: id,
      nonce: nonce.toLowerCase(),
    });

    // Dynamic import: native SDK, server-only, never bundled for browser.
    const sdk = await import('@primuslabs/zktls-core-sdk');
    const PrimusCoreTLS = sdk.PrimusCoreTLS || sdk.default?.PrimusCoreTLS;
    if (typeof PrimusCoreTLS !== 'function') throw new Error('PrimusCoreTLS export missing');

    const zkTLS = new PrimusCoreTLS();
    await zkTLS.init(appId, appSecret, 'auto');

    const request = {
      url: `https://api.github.com/repos/${m.repo}`,
      method: 'GET',
      header: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'MicroMarket-Primus/0.1',
      },
      body: '',
    };
    const responseResolves = [
      { keyName: 'full_name', parseType: 'json', parsePath: '$.full_name' },
      { keyName: 'stargazers_count', parseType: 'json', parsePath: '$.stargazers_count' },
    ];

    // Third argument sets userAddress -> attestation.recipient.
    const attRequest = zkTLS.generateRequestParams(request, responseResolves, resolver);
    attRequest.setAttMode({ algorithmType: 'proxytls' });
    attRequest.setAdditionParams(additionParams);

    const attestation = await zkTLS.startAttestation(attRequest, 2 * 60 * 1000);
    const valid = await zkTLS.verifyAttestation(attestation);
    if (valid !== true) throw new Error('local verifyAttestation failed');

    return NextResponse.json({ attestation });
  } catch (e) {
    return NextResponse.json({ error: e.message || String(e) }, { status: 400 });
  }
}
