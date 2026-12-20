import { NextResponse } from 'next/server';
import { prepareNonce } from '../../../lib/nonceCrypto';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Returns { nonceHash, blob }. The plaintext nonce stays server-side
// (encrypted in blob). Store blob in the browser until resolve.
export async function POST() {
  try {
    const { nonceHash, blob } = prepareNonce();
    return NextResponse.json({ nonceHash, blob });
  } catch (e) {
    return NextResponse.json({ error: e.message }, { status: 500 });
  }
}
