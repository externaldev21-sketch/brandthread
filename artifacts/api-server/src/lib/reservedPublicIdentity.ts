/** Shared impersonation protection for public storefront hosts and @usernames. */
export const RESERVED_PUBLIC_IDENTITY_NAMES: ReadonlySet<string> = new Set([
  "www", "api", "admin", "app", "mail", "help", "support", "brandthread",
  "cname", "cdn", "static", "assets", "status", "docs", "blog", "auth",
  "login", "account", "accounts", "dashboard", "shop", "store", "stores",
  "billing", "pay", "payment", "payments", "checkout", "smtp", "imap", "pop", "ftp",
  "ns", "ns1", "ns2", "mx", "dev", "staging", "test", "preview", "root",
  "secure", "signin", "verify", "security", "official", "update",
  "apple", "google", "stripe", "paypal", "instagram", "tiktok", "meta", "facebook",
  "about", "legal", "privacy", "terms", "careers", "press", "team", "staff", "mod", "moderator",
  "verification", "safety", "trust", "abuse", "seller", "sellers", "orders", "returns", "refunds", "wallet", "giftcards",
]);

const IMPERSONATION_PREFIXES = new Set([
  "secure", "login", "signin", "verify", "security", "account", "accounts",
  "support", "help", "official", "billing", "payment", "payments", "update",
  "apple", "google", "stripe", "paypal", "instagram", "tiktok", "meta", "facebook",
]);

export function isReservedPublicIdentity(raw: string): boolean {
  const value = raw.trim().replace(/^@+/, "").toLowerCase();
  const compact = value.replace(/[-_.]/g, "");
  return compact.includes("brandthread")
    || RESERVED_PUBLIC_IDENTITY_NAMES.has(compact)
    || IMPERSONATION_PREFIXES.has(value.split(/[-_.]/, 1)[0]);
}
