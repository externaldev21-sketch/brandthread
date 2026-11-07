/** Shared display formatting only; never use formatted values for calculations. */
export function formatMoney(cents: number, currency = "USD"): string {
  return (cents / 100).toLocaleString("en-US", {
    style: "currency", currency, minimumFractionDigits: 2, maximumFractionDigits: 2,
  });
}
