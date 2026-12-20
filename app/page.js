'use client';

import { useCallback, useEffect, useState } from 'react';
import { ethers } from 'ethers';
import {
  CHAIN_ID, CHAIN_ID_HEX, RPC_URL, EXPLORER, VERIFIER, TOKEN, MARKET,
  TOKEN_ABI, MARKET_ABI,
} from '../lib/config';

const fmt = (v) => ethers.formatUnits(v ?? 0n, 6);
const short = (a) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : '');

// Verified demo evidence, shown to every visitor (not only the browser that
// resolved the market). The full signed attestation is in the resolve
// transaction's calldata on BaseScan.
const DEMO_PROOF = {
  marketId: 1,
  repo: 'vercel/next.js',
  threshold: '144000',
  finalStars: '144067',
  outcome: 'YES won',
  resolveTx: '0xb3c724b8dcc4a6008691974663668887a2e492387f3d4d5d7e8fd624f0e3d933',
  claimTx: '0x490f0b65983628ed74cb39bdb00f6713e3fe9fd2e2aac8f0cc04c6edfeeab524',
};

export default function Page() {
  const [account, setAccount] = useState('');
  const [balance, setBalance] = useState(null);
  const [markets, setMarkets] = useState([]);
  const [loadingMarkets, setLoadingMarkets] = useState(true);
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const [proof, setProof] = useState(null); // { attestation, txHash, marketId }
  const [form, setForm] = useState({ repo: 'vercel/next.js', threshold: '', minutes: '10' });
  const [betAmt, setBetAmt] = useState({});

  const readContracts = useCallback(() => {
    const provider = new ethers.JsonRpcProvider(RPC_URL, CHAIN_ID);
    return {
      provider,
      token: new ethers.Contract(TOKEN, TOKEN_ABI, provider),
      market: new ethers.Contract(MARKET, MARKET_ABI, provider),
    };
  }, []);

  const refresh = useCallback(async () => {
    try {
      const { token, market } = readContracts();
      const count = Number(await market.marketCount());
      const list = [];
      for (let id = 1; id <= count; id++) {
        const m = await market.getMarket(id);
        const entry = { id, ...Object.fromEntries(
          ['creator','repo','threshold','deadline','nonceHash','yesPool','noPool','resolved','yesWon','cancelled','finalStars','resolver','bountyPaid','distributable']
            .map((k) => [k, m[k]])) };
        if (account) {
          const [claimed, payout, yesStake, noStake] = await Promise.all([
            market.claimed(id, account),
            market.previewPayout(id, account),
            market.yesStake(id, account),
            market.noStake(id, account),
          ]);
          entry.claimed = claimed;
          entry.payout = payout;
          entry.myStake = yesStake + noStake;
        }
        list.push(entry);
      }
      setMarkets(list.reverse());
      if (account) setBalance(await token.balanceOf(account));
    } catch (e) {
      setStatus(`Read failed: ${e.message}`);
    } finally {
      setLoadingMarkets(false);
    }
  }, [account, readContracts]);

  useEffect(() => { refresh(); }, [refresh]);

  useEffect(() => {
    try {
      const saved = localStorage.getItem('micromarket-last-proof');
      if (saved) setProof(JSON.parse(saved));
    } catch (_) {}
  }, []);

  async function signerContracts() {
    if (!window.ethereum) throw new Error('No wallet found. Install MetaMask or Rabby.');
    const provider = new ethers.BrowserProvider(window.ethereum);
    const net = await provider.getNetwork();
    if (Number(net.chainId) !== CHAIN_ID) {
      await window.ethereum.request({
        method: 'wallet_switchEthereumChain', params: [{ chainId: CHAIN_ID_HEX }],
      });
    }
    const signer = await provider.getSigner();
    return {
      signer,
      address: await signer.getAddress(),
      token: new ethers.Contract(TOKEN, TOKEN_ABI, signer),
      market: new ethers.Contract(MARKET, MARKET_ABI, signer),
    };
  }

  async function run(label, fn) {
    setBusy(true); setStatus(`${label}…`);
    try {
      const msg = await fn();
      setStatus(msg || `${label} done.`);
      await refresh();
    } catch (e) {
      setStatus(`${label} failed: ${e.shortMessage || e.message}`);
    } finally { setBusy(false); }
  }

  const connect = () => run('Connect wallet', async () => {
    const { address } = await signerContracts();
    setAccount(address);
    return `Connected ${address} on Base Sepolia.`;
  });

  const faucet = () => run('Faucet', async () => {
    const { token } = await signerContracts();
    const tx = await token.faucet(); await tx.wait();
    return `Faucet done: ${EXPLORER}/tx/${tx.hash}`;
  });

  const createMarket = () => run('Create market', async () => {
    const repo = form.repo.trim();
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) {
      throw new Error('Repo must look like owner/repo, for example vercel/next.js.');
    }
    if (!/^\d+$/.test(form.threshold.trim()) || BigInt(form.threshold) <= 0n) {
      throw new Error('Star threshold must be a whole number above 0.');
    }
    const minutes = Number(form.minutes);
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 10080) {
      throw new Error('Deadline must be between 1 and 10080 minutes (7 days).');
    }
    const { market } = await signerContracts();
    const res = await fetch('/api/nonce', { method: 'POST' });
    const { nonceHash, blob, error } = await res.json();
    if (error) throw new Error(error);
    const deadline = Math.floor(Date.now() / 1000) + minutes * 60;
    const tx = await market.createMarket(repo, BigInt(form.threshold), deadline, nonceHash);
    const receipt = await tx.wait();
    let id = null;
    for (const log of receipt.logs) {
      try {
        const parsed = market.interface.parseLog(log);
        if (parsed?.name === 'MarketCreated') id = Number(parsed.args.marketId);
      } catch (_) {}
    }
    if (id) localStorage.setItem(`micromarket-blob-${id}`, blob);
    return `Market #${id} created. Keep this browser: the encrypted nonce blob for resolve is stored locally. Tx: ${EXPLORER}/tx/${tx.hash}`;
  });

  const bet = (id, yes) => run(`Bet ${yes ? 'YES' : 'NO'} on #${id}`, async () => {
    const rawAmount = (betAmt[id] ?? '10').toString().trim();
    if (!/^\d+(\.\d{1,6})?$/.test(rawAmount) || Number(rawAmount) <= 0) {
      throw new Error('Bet amount must be a number above 0, for example 10 or 2.5.');
    }
    const { token, market, address } = await signerContracts();
    const amount = ethers.parseUnits(rawAmount, 6);
    const allowance = await token.allowance(address, MARKET);
    if (allowance < amount) {
      const atx = await token.approve(MARKET, amount); await atx.wait();
    }
    const tx = await market.bet(id, yes, amount); await tx.wait();
    return `Bet placed. Tx: ${EXPLORER}/tx/${tx.hash}`;
  });

  const resolve = (id) => run(`Resolve #${id} with Primus proof`, async () => {
    const { market, address } = await signerContracts();
    const blob = localStorage.getItem(`micromarket-blob-${id}`);
    if (!blob) throw new Error('Nonce blob not found in this browser (market was created elsewhere).');
    setStatus('Generating Primus zkTLS proof (can take up to ~2 minutes)…');
    const res = await fetch('/api/proof', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ marketId: id, resolver: address, blob }),
    });
    const data = await res.json();
    if (data.error) throw new Error(data.error);
    setProof({ attestation: data.attestation, marketId: id, txHash: '' });
    const tx = await market.resolve(id, data.attestation);
    await tx.wait();
    const savedProof = { attestation: data.attestation, marketId: id, txHash: tx.hash };
    setProof(savedProof);
    try { localStorage.setItem('micromarket-last-proof', JSON.stringify(savedProof)); } catch (_) {}
    return `Resolved. Tx: ${EXPLORER}/tx/${tx.hash}`;
  });

  const claim = (id, refund) => run(refund ? `Refund #${id}` : `Claim #${id}`, async () => {
    const { market } = await signerContracts();
    const tx = refund ? await market.claimRefund(id) : await market.claim(id);
    await tx.wait();
    return `Done. Tx: ${EXPLORER}/tx/${tx.hash}`;
  });

  return (
    <main className="wrap">
      <header className="top">
        <div>
          <div className="logo">Micro<span>Market</span></div>
          <div className="byline">
            Built by{' '}
            <a href="https://x.com/Slytherin_salaz" target="_blank" rel="noreferrer">Slytherin_salaz</a>
            {' '}· Base Sepolia testnet
          </div>
        </div>
        <div className="row">
          {account && <span className="badge">{short(account)}{balance !== null ? ` · ${fmt(balance)} mUSDC` : ''}</span>}
          <button onClick={connect} disabled={busy}>{account ? 'Reconnect' : 'Connect wallet'}</button>
          <button className="ghost" onClick={faucet} disabled={busy}>Faucet 1,000 mUSDC</button>
        </div>
      </header>

      <section className="hero">
        <h1>Small markets. <em>zkTLS settlement.</em></h1>
        <p>
          Will a GitHub repo pass a star threshold by the deadline? Bet YES or NO with test
          mUSDC. After the deadline, a Primus zkTLS attestation of the GitHub API response is
          verified on-chain and the pool pays out — the resolver earns a 1% bounty.
        </p>
        <p className="muted">
          Honest limits: this is not oracle-less or fully trustless. You trust the Primus
          attestor and GitHub&apos;s API, and resolution needs the backend holding the market&apos;s
          secret nonce. If nobody resolves within 7 days, stakes refund in full.
        </p>
      </section>

      {status && <div className="card status">{status}</div>}

      <section className="card">
        <h2>Create a market</h2>
        <div className="grid">
          <div>
            <label>GitHub repo (owner/repo, exact case)</label>
            <input value={form.repo} onChange={(e) => setForm({ ...form, repo: e.target.value })} />
          </div>
          <div>
            <label>Star threshold (YES wins at or above)</label>
            <input type="number" min="1" value={form.threshold}
              onChange={(e) => setForm({ ...form, threshold: e.target.value })} placeholder="144200" />
          </div>
          <div>
            <label>Deadline (minutes from now)</label>
            <input type="number" min="1" value={form.minutes}
              onChange={(e) => setForm({ ...form, minutes: e.target.value })} />
          </div>
        </div>
        <p className="muted">
          Proof window is deadline → deadline + 1 hour. For a demo, use a short deadline and
          resolve right after it passes.
        </p>
        <button onClick={createMarket} disabled={busy || !form.threshold}>Create market</button>
      </section>

      <section>
        <h2>Markets</h2>
        {loadingMarkets && <p className="muted">Loading markets from Base Sepolia…</p>}
        {!loadingMarkets && markets.length === 0 && (
          <p className="muted">No markets yet. Create the first one above.</p>
        )}
        <div className="grid">
          {markets.map((m) => {
            const yes = Number(fmt(m.yesPool)), no = Number(fmt(m.noPool));
            const total = yes + no;
            const deadline = Number(m.deadline);
            const past = Date.now() / 1000 >= deadline;
            return (
              <article className="card" key={m.id} style={{ margin: 0 }}>
                <div className="row" style={{ justifyContent: 'space-between' }}>
                  <strong>#{m.id} · {m.repo}</strong>
                  <span className="badge">
                    {m.cancelled ? 'Cancelled' : m.resolved ? (m.yesWon ? 'YES won' : 'NO won') : past ? 'Awaiting proof' : 'Open'}
                  </span>
                </div>
                <p className="muted">
                  ≥ {m.threshold.toString()} stars by {new Date(deadline * 1000).toLocaleString()}
                  {m.resolved && <> · final stars: {m.finalStars.toString()} · resolver {short(m.resolver)}</>}
                </p>
                <div className="poolbar">
                  <div className="yes" style={{ width: total ? `${(yes / total) * 100}%` : '50%' }} />
                </div>
                <p className="muted">YES pool {yes} mUSDC · NO pool {no} mUSDC</p>
                {!m.resolved && !m.cancelled && !past && (
                  <>
                    <label>Bet amount (mUSDC)</label>
                    <input type="number" min="0" step="any" value={betAmt[m.id] ?? '10'}
                      onChange={(e) => setBetAmt({ ...betAmt, [m.id]: e.target.value })} />
                    <div className="row" style={{ marginTop: 10 }}>
                      <button onClick={() => bet(m.id, true)} disabled={busy}>Bet YES</button>
                      <button className="no" onClick={() => bet(m.id, false)} disabled={busy}>Bet NO</button>
                    </div>
                  </>
                )}
                {!m.resolved && !m.cancelled && past && (
                  <button onClick={() => resolve(m.id)} disabled={busy}>Resolve with Primus proof</button>
                )}
                {m.resolved && account && m.claimed && (
                  <span className="badge">Payout claimed ✓</span>
                )}
                {m.resolved && account && !m.claimed && m.payout > 0n && (
                  <button onClick={() => claim(m.id, false)} disabled={busy}>
                    Claim payout ({fmt(m.payout)} mUSDC)
                  </button>
                )}
                {m.resolved && account && !m.claimed && !(m.payout > 0n) && (
                  <p className="muted">No payout for this wallet on this market.</p>
                )}
                {m.resolved && !account && (
                  <p className="muted">Connect wallet to see your payout.</p>
                )}
                {(m.cancelled || (!m.resolved && Date.now() / 1000 > deadline + 7 * 86400)) &&
                  account && !m.claimed && m.myStake > 0n && (
                  <button className="ghost" onClick={() => claim(m.id, true)} disabled={busy}>
                    Claim refund ({fmt(m.myStake)} mUSDC)
                  </button>
                )}
                {(m.cancelled || (!m.resolved && Date.now() / 1000 > deadline + 7 * 86400)) &&
                  account && m.claimed && (
                  <span className="badge">Refund claimed ✓</span>
                )}
              </article>
            );
          })}
        </div>
      </section>

      <section className="card">
        <h2>Proof Inspector</h2>
        <p className="muted">
          Contracts on Base Sepolia:{' '}
          <a href={`${EXPLORER}/address/${MARKET}`} target="_blank" rel="noreferrer">MicroMarket</a>{' · '}
          <a href={`${EXPLORER}/address/${VERIFIER}`} target="_blank" rel="noreferrer">Primus verifier</a>{' · '}
          <a href={`${EXPLORER}/address/${TOKEN}`} target="_blank" rel="noreferrer">mUSDC</a>
        </p>
        {proof ? (
          <>
            <p className="muted">
              Market #{proof.marketId}
              {proof.txHash && <> · <a href={`${EXPLORER}/tx/${proof.txHash}`} target="_blank" rel="noreferrer">resolve tx on BaseScan</a></>}
            </p>
            <pre>{JSON.stringify(proof.attestation, null, 2)}</pre>
          </>
        ) : (
          <>
            <p className="muted">
              Verified demo proof — Market #{DEMO_PROOF.marketId} · {DEMO_PROOF.repo} ·{' '}
              ≥ {DEMO_PROOF.threshold} stars · final stars: {DEMO_PROOF.finalStars} ·{' '}
              {DEMO_PROOF.outcome}
            </p>
            <p className="muted">
              A real Primus zkTLS attestation settled this market on-chain. The full signed
              attestation is in the resolve transaction&apos;s calldata on BaseScan:{' '}
              <a href={`${EXPLORER}/tx/${DEMO_PROOF.resolveTx}`} target="_blank" rel="noreferrer">
                resolve tx
              </a>
              {' · '}
              <a href={`${EXPLORER}/tx/${DEMO_PROOF.claimTx}`} target="_blank" rel="noreferrer">
                claim tx
              </a>
            </p>
            <p className="muted">
              Resolve a market in this browser and its signed Primus attestation will also
              appear here, exactly as submitted on-chain.
            </p>
          </>
        )}
      </section>

      <footer>
        MicroMarket by{' '}
        <a href="https://x.com/Slytherin_salaz" target="_blank" rel="noreferrer">Slytherin_salaz</a>
        {' '}·{' '}
        <a href="https://github.com/peyman1175/primus-micromarket" target="_blank" rel="noreferrer">
          GitHub
        </a>
        {' '}·{' '}
        <a href={`${EXPLORER}/tx/${DEMO_PROOF.resolveTx}`} target="_blank" rel="noreferrer">
          Demo resolve tx
        </a>
        {' '}· Testnet only, mUSDC has no value. Settlement proof: Primus zkTLS (proxytls),
        verified by an immutable-attestor verifier contract with no admin key.
      </footer>
    </main>
  );
}
