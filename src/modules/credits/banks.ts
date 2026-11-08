/**
 * Fallback list of Nigerian banks and their NIP institution codes, used for payout accounts while
 * Rubies' bank list isn't switched on. Check codes against Rubies' /banklist before relying on them.
 */
export const NIGERIAN_BANKS: { code: string; name: string }[] = [
  { code: '000014', name: 'Access Bank' },
  { code: '000005', name: 'Access Bank (Diamond)' },
  { code: '000010', name: 'Ecobank' },
  { code: '000007', name: 'Fidelity Bank' },
  { code: '000016', name: 'First Bank of Nigeria' },
  { code: '000003', name: 'FCMB' },
  { code: '000013', name: 'GTBank' },
  { code: '000020', name: 'Heritage Bank' },
  { code: '000006', name: 'Jaiz Bank' },
  { code: '000002', name: 'Keystone Bank' },
  { code: '090267', name: 'Kuda MFB' },
  { code: '090405', name: 'Moniepoint MFB' },
  { code: '100004', name: 'OPay' },
  { code: '100033', name: 'PalmPay' },
  { code: '000008', name: 'Polaris Bank' },
  { code: '000023', name: 'Providus Bank' },
  { code: '090175', name: 'Rubies MFB' },
  { code: '000012', name: 'Stanbic IBTC' },
  { code: '000001', name: 'Sterling Bank' },
  { code: '000018', name: 'Union Bank' },
  { code: '000004', name: 'UBA' },
  { code: '000011', name: 'Unity Bank' },
  { code: '000017', name: 'Wema Bank (ALAT)' },
  { code: '000015', name: 'Zenith Bank' },
];
