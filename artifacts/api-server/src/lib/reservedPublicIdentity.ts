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

// Restrict concatenated matching to impersonation-risk words. Short infra
// tokens (app, mod, pay, etc.) would also block unrelated legitimate names.
export const IMPERSONATION_EDGE_WORDS = [
  "secure", "security", "support", "help", "official", "admin", "administrator",
  "login", "signin", "verify", "verification", "account", "accounts",
  "billing", "payment", "payments", "password", "safety", "trust", "team",
] as const;

/** Reviewed brand names/aliases. These need an account- and surface-bound grant. */
export const APPROVAL_REQUIRED_BRANDS = [
  "nike", "adidas", "jordan", "newbalance", "converse", "vans", "puma", "asics",
  "supreme", "stussy", "bape", "abathingape", "offwhite", "palace", "kith",
  "fearofgod", "chromehearts", "louisvuitton", "gucci", "prada", "dior",
  "balenciaga", "stoneisland",
] as const;

export function brandRequiringApproval(raw: string): string | null {
  const compact = raw.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]/g, "");
  return APPROVAL_REQUIRED_BRANDS.find((brand) => compact.includes(brand)) ?? null;
}

export function isReservedPublicIdentity(raw: string): boolean {
  const value = raw.trim().replace(/^@+/, "").toLowerCase();
  const compact = value.replace(/[-_.]/g, "");
  return compact.includes("brandthread")
    || RESERVED_PUBLIC_IDENTITY_NAMES.has(compact)
    || IMPERSONATION_EDGE_WORDS.some((word) => compact.startsWith(word) || compact.endsWith(word))
    || IMPERSONATION_PREFIXES.has(value.split(/[-_.]/, 1)[0]);
}
