export async function charge(gatewayUrl, invoice) {
  const res = await fetch(`${gatewayUrl}/charges`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      amount_cents: invoice.amount_cents,
      currency: invoice.currency,
      reference: `invoice-${invoice.id}`,
    }),
  });
  return res.text();
}
