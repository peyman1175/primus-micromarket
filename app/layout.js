import './globals.css';

export const metadata = {
  title: 'MicroMarket — small markets, zkTLS settlement',
  description:
    'Parimutuel YES/NO markets on GitHub star counts, settled by a Primus zkTLS attestation verified on Base Sepolia.',
};

export default function RootLayout({ children }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
