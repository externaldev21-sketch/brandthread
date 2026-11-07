import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { proxyMock, listConnectionsMock } = vi.hoisted(() => ({
  proxyMock: vi.fn(),
  listConnectionsMock: vi.fn(),
}));

vi.mock("@replit/connectors-sdk", () => ({
  ReplitConnectors: class {
    proxy = proxyMock;
    listConnections = listConnectionsMock;
  },
}));

import {
  isBrandthreadEmailConfigured,
  isOrderConfirmationEligibleStatus,
  renderBrandthreadEmail,
  sendBrandthreadEmail,
  sendManufacturerSignupEmail,
  sendAbandonedCartEmail,
  sendOrderShippingEmail,
  sendOrderDeliveredEmail,
  sendPayoutEmail,
  sendReturnStatusEmail,
  sendTeamInviteEmail,
  sendWelcomeEmail,
  renderTrialReminderEmail,
  renderDisputeEmail,
} from "../brandthreadEmail";

beforeEach(() => {
  proxyMock.mockReset();
  listConnectionsMock.mockReset();
  listConnectionsMock.mockResolvedValue([]);
  vi.stubEnv("RESEND_API_KEY", "");
  vi.stubEnv("MAIL_FROM", "");
  vi.stubEnv("RESEND_FROM_EMAIL", "");
  vi.stubEnv("BRANDTHREAD_MAILING_ADDRESS", "100 Test Street, Test City, TX 75001");
});

describe("dispute email", () => {
  it("tells prepaid-return buyers to send the parcel and wait for delivery", async () => {
    vi.stubEnv("RESEND_API_KEY", "re_test_dummy");
    vi.stubEnv("RESEND_FROM_EMAIL", "Brandthread <orders@brandthread.app>");
    const send = vi.fn(async (_url: unknown, _init?: RequestInit) => ({ ok: true, status: 200, json: async () => ({ id: "email" }) }));
    vi.stubGlobal("fetch", send);
    expect(await sendReturnStatusEmail({
      to: "buyer@example.com", orderNumber: "BT-1234", status: "approved",
      prepaidLabel: true, idempotencyKey: "test-prepaid-return",
    })).toBe(true);
    const payload = JSON.parse(String(send.mock.calls[0]![1]!.body));
    expect(payload.html).toContain("Send it back with the prepaid label in the app.");
    expect(payload.html).toContain("refunded when it reaches the seller.");
  });
  it("keeps marketing footers distinct and requires a real mailing-address configuration", () => {
    const options = { preheader: "News", title: "News", bodyHtml: "<p>News</p>", marketing: { unsubscribeUrl: "https://brandthread.app/api/public/emails/unsubscribe/test" } };
    const html = renderBrandthreadEmail(options);
    expect(html).not.toContain("transactional message");
    expect(html).toContain("100 Test Street");
    expect(html).toContain("Unsubscribe from these emails");
    vi.stubEnv("BRANDTHREAD_MAILING_ADDRESS", "");
    expect(() => renderBrandthreadEmail(options)).toThrow("BRANDTHREAD_MAILING_ADDRESS");
    expect(renderBrandthreadEmail({ preheader: "Order", title: "Order", bodyHtml: "" })).toContain("transactional message");
  });

  it.each([
    ["original", "to your original payment method"],
    ["thread_cash", "to your Thread Cash balance"],
    ["store_credit", "as store credit"],
    [undefined, "We issued a refund of"],
  ] as const)("names the actual %s refund destination", async (refundMethod, expected) => {
    vi.stubEnv("RESEND_API_KEY", "re_test");
    const fetchMock = vi.fn(async (_url: unknown, _init?: unknown) => ({ ok: true, status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    expect(await sendReturnStatusEmail({ to: "buyer@example.com", orderNumber: "BT-4821", status: "refunded", refundAmountCents: 1200, refundMethod, idempotencyKey: "test-refund" })).toBe(true);
    const html = JSON.parse((fetchMock.mock.calls[0][1] as { body: string }).body).html;
    expect(html).toContain(expected);
    if (refundMethod !== "original") expect(html).not.toContain("original payment method");
  });
  it.each(["created", "evidence_due_soon"] as const)("renders %s with amount, order and seller-local deadline", (kind) => {
    const email = renderDisputeEmail({
      to: "seller@example.test", disputeId: "dispute/123", kind,
      amountCents: 4200, currency: "usd", orderNumber: "BT-4821",
      evidenceDueBy: new Date("2026-11-01T02:00:00Z"),
      timezone: "America/Chicago", idempotencyKey: "dispute-test",
    });
    expect(email.subject).toContain("$42.00");
    expect(email.subject).toContain("BT-4821");
    expect(email.html).toContain("October 31, 2026");
    expect(email.html).toContain("9:00 PM");
    expect(email.html).toContain("CDT");
    expect(email.html).not.toContain("November 1");
    expect(email.html).toContain("/dispute-detail?disputeId=dispute%2F123");
    expect(email.html).toContain("transactional message");
  });

  it("does not invent a deadline when Stripe has not provided one", () => {
    const email = renderDisputeEmail({
      to: "seller@example.test", disputeId: "d1", kind: "created", amountCents: 4200,
      currency: "usd", timezone: "America/Chicago", idempotencyKey: "dispute-test",
    });
    expect(email.html).toContain("Open the dispute to check its response deadline.");
  });
});

describe("trial reminder email", () => {
  it.each([undefined, "invalid-zone"])("uses Pacific when the seller timezone is %s", (timezone) => {
    const email = renderTrialReminderEmail({
      to: "seller@example.test", planLabel: "Growth", timezone,
      billing: { source: "stripe", amount: "$431.23", period: "year" },
      trialEndsAt: new Date("2026-11-01T06:30:00Z"),
      manageUrl: "https://example.test/subscription", idempotencyKey: "trial-pacific",
    });
    expect(email.subject).toBe("Your Brandthread free trial ends October 31");
    expect(email.html).toContain("$431.23/year");
    expect(email.html).not.toContain("November 1");
    expect(email.html).not.toContain("/month");
  });

  it.each([
    ["stripe", "$490", "year", "Your card will be charged $490/year."],
    ["app_store", null, "month", "Your Apple ID will be charged the renewal price shown in your App Store subscriptions (billed every month)."],
    ["play_store", null, "year", "Your Google account will be charged the renewal price shown in your Google Play subscriptions (billed every year)."],
  ] as const)("renders %s billing in the seller's timezone", (source, amount, period, text) => {
    const email = renderTrialReminderEmail({
      to: "seller@example.test", planLabel: "Growth",
      billing: { source, amount, period }, timezone: "America/Chicago",
      trialEndsAt: new Date("2026-11-01T02:00:00Z"),
      manageUrl: "https://example.test/subscription", idempotencyKey: "trial-test",
    });
    expect(email.subject).toBe("Your Brandthread free trial ends October 31");
    expect(email.html).toContain(text);
    expect(email.html).not.toContain("November 1");
    if (source !== "stripe") expect(email.html).not.toContain("your card");
    expect(email.html).toContain("https://example.test/subscription");
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("Brandthread transactional email", () => {
  it("never confirms orders that are being refunded or are cancelled", () => {
    expect(isOrderConfirmationEligibleStatus("pending")).toBe(true);
    expect(isOrderConfirmationEligibleStatus("shipped")).toBe(true);
    expect(isOrderConfirmationEligibleStatus("refund_pending")).toBe(false);
    expect(isOrderConfirmationEligibleStatus("cancelled")).toBe(false);
  });

  it("renders the canonical logo and chrome, black, and white brand frame", () => {
    const html = renderBrandthreadEmail({
      preheader: "A short preview",
      eyebrow: "Order confirmed",
      title: "Thanks for your order",
      bodyHtml: "<p>Your order is ready.</p>",
    });

    expect(html).toContain('src="cid:brandthread-logo"');
    expect(html).toContain("linear-gradient(135deg,#050505");
    expect(html).toContain("background:#ffffff");
    expect(html).toContain("max-width:620px");
    expect(html).toContain('alt="Brandthread"');
  });

  describe("via the Replit Resend connector", () => {
    it("sends through the connector proxy and reports configured", async () => {
      listConnectionsMock.mockResolvedValue([
        { id: "conn_1", connector_name: "resend", metadata: { from_email: "Brandthread <hello@brandthread.app>" } },
      ]);
      proxyMock.mockResolvedValue({ ok: true, status: 202 });

      await expect(isBrandthreadEmailConfigured()).resolves.toBe(true);

      const sent = await sendBrandthreadEmail({
        to: "buyer@example.com",
        subject: "Welcome",
        html: "<p>Welcome</p>",
        idempotencyKey: "welcome/1",
      });

      expect(sent).toBe(true);
      expect(proxyMock).toHaveBeenCalledWith(
        "resend",
        "/emails",
        expect.objectContaining({
          method: "POST",
          headers: { "Idempotency-Key": "welcome/1" },
        }),
      );
      const body = proxyMock.mock.calls[0][2].body;
      expect(body.from).toBe("Brandthread <no-reply@brandthread.app>");
    });

    it("prefers MAIL_FROM, then RESEND_FROM_EMAIL, even with a connector", async () => {
      vi.stubEnv("RESEND_FROM_EMAIL", "Brandthread <orders@brandthread.app>");
      vi.stubEnv("MAIL_FROM", "  Brandthread <news@brandthread.app>  ");
      listConnectionsMock.mockResolvedValue([
        { id: "conn_1", connector_name: "resend", metadata: { from_email: "Brandthread <hello@brandthread.app>" } },
      ]);
      proxyMock.mockResolvedValue({ ok: true, status: 202 });

      await sendBrandthreadEmail({ to: "buyer@example.com", subject: "Welcome", html: "<p>Welcome</p>" });

      expect(proxyMock.mock.calls[0][2].body.from).toBe("Brandthread <news@brandthread.app>");
      vi.stubEnv("MAIL_FROM", " ");
      await sendBrandthreadEmail({ to: "buyer@example.com", subject: "Welcome", html: "<p>Welcome</p>" });
      expect(proxyMock.mock.calls[1][2].body.from).toBe("Brandthread <orders@brandthread.app>");
    });

    it("uses the verified-domain default when neither sender setting is present", async () => {
      listConnectionsMock.mockResolvedValue([{ id: "conn_1", connector_name: "resend" }]);
      proxyMock.mockResolvedValue({ ok: true, status: 202 });

      await sendBrandthreadEmail({ to: "buyer@example.com", subject: "Welcome", html: "<p>Welcome</p>" });

      expect(proxyMock.mock.calls[0][2].body.from).toBe("Brandthread <no-reply@brandthread.app>");
    });

    it("reports failure without throwing when the connector proxy rejects the request", async () => {
      listConnectionsMock.mockResolvedValue([{ id: "conn_1", connector_name: "resend" }]);
      proxyMock.mockResolvedValue({ ok: false, status: 503 });

      await expect(sendBrandthreadEmail({
        to: "buyer@example.com",
        subject: "Welcome",
        html: "<p>Welcome</p>",
      })).resolves.toBe(false);
    });
  });

  describe("RESEND_API_KEY fallback", () => {
    it("uses the env var directly when no connector is available", async () => {
      listConnectionsMock.mockResolvedValue([]);
      vi.stubEnv("RESEND_API_KEY", "test-key");
      const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 202 });
      vi.stubGlobal("fetch", fetchMock);

      await expect(isBrandthreadEmailConfigured()).resolves.toBe(true);

      const sent = await sendBrandthreadEmail({
        to: "buyer@example.com",
        subject: "Order confirmed",
        html: "<p>Confirmed</p>",
        idempotencyKey: "order-confirmation/order-1",
      });

      expect(sent).toBe(true);
      expect(proxyMock).not.toHaveBeenCalled();
      expect(fetchMock).toHaveBeenCalledWith(
        "https://api.resend.com/emails",
        expect.objectContaining({
          headers: expect.objectContaining({
            Authorization: "Bearer test-key",
            "Idempotency-Key": "order-confirmation/order-1",
          }),
        }),
      );
    });

    it("falls back to the env var when listing connections throws", async () => {
      listConnectionsMock.mockRejectedValue(new Error("no Replit identity available locally"));
      vi.stubEnv("RESEND_API_KEY", "test-key");
      const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 202 });
      vi.stubGlobal("fetch", fetchMock);

      await expect(sendBrandthreadEmail({
        to: "buyer@example.com",
        subject: "Welcome",
        html: "<p>Welcome</p>",
      })).resolves.toBe(true);
      expect(fetchMock).toHaveBeenCalled();
    });

    it("escapes recipient-facing content and links", async () => {
      vi.stubEnv("RESEND_API_KEY", "test-key");
      const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 202 });
      vi.stubGlobal("fetch", fetchMock);

      await sendReturnStatusEmail({
        to: "buyer@example.com",
        orderNumber: 'BT-1"><script>alert(1)</script>',
        status: "denied",
        sellerResponse: "<img src=x onerror=alert(1)>",
        idempotencyKey: "return-status/1/denied",
      });

      const request = fetchMock.mock.calls[0][1];
      const body = JSON.parse(request.body);
      expect(body.html).not.toContain("<script>");
      expect(body.html).not.toContain("<img src=x");
      expect(body.html).toContain("&lt;script&gt;");
      expect(body.html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    });

    // The order receipt has its own seller-branded layout (orderReceiptEmail.test.ts).
    it("uses one branded frame for every other transactional email type", async () => {
      vi.stubEnv("RESEND_API_KEY", "test-key");
      const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 202 });
      vi.stubGlobal("fetch", fetchMock);

      await sendWelcomeEmail({
        to: "buyer@example.com",
        name: "Alex",
        accountType: "buyer",
        idempotencyKey: "welcome/user-1",
      });
      await sendOrderShippingEmail({
        to: "buyer@example.com",
        orderNumber: "BT-00001",
        carrier: "UPS",
        trackingNumber: "1Z999",
        idempotencyKey: "order-shipped/order-1",
      });
      await sendOrderShippingEmail({
        to: "buyer@example.com",
        orderNumber: "BT-00001",
        carrier: "UPS",
        trackingNumber: "1Z999",
        trackingUpdate: true,
        idempotencyKey: "order-tracking/order-1/fingerprint",
      });
      await sendReturnStatusEmail({
        to: "buyer@example.com",
        orderNumber: "BT-00001",
        status: "refunded",
        refundAmountCents: 5000,
        idempotencyKey: "return-status/return-1/refunded",
      });
      await sendManufacturerSignupEmail({
        to: "factory@example.com",
        businessName: "North Factory",
        idempotencyKey: "manufacturer-signup/manufacturer-1",
      });
      await sendTeamInviteEmail({
        to: "member@example.com",
        ownerName: "Studio One",
        role: "staff",
        inviteUrl: "https://brandthread.app/team-invite?token=one",
        idempotencyKey: "team-invite/invite-1",
      });

      expect(fetchMock).toHaveBeenCalledTimes(6);
      for (const [, request] of fetchMock.mock.calls) {
        const body = JSON.parse(request.body);
        expect(body.html).toContain('src="cid:brandthread-logo"');
        expect(body.html).toContain("linear-gradient(135deg,#050505");
        expect(body.from).toContain("Brandthread");
        expect(body.attachments).toEqual([
          expect.objectContaining({
            filename: "brandthread-logo.png",
            content_id: "brandthread-logo",
          }),
        ]);
        expect(body.attachments[0].content).toMatch(/^iVBOR/);
      }
    });

    it("links the shipped email's button to the carrier's tracking page", async () => {
      vi.stubEnv("RESEND_API_KEY", "test-key");
      const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 202 });
      vi.stubGlobal("fetch", fetchMock);

      await sendOrderShippingEmail({
        to: "buyer@example.com",
        orderNumber: "BT-00001",
        carrier: "UPS",
        trackingNumber: "1Z999AA10123456784",
        trackingUrl: "https://www.ups.com/track?tracknum=1Z999AA10123456784",
        idempotencyKey: "order-shipped/order-1",
      });

      const body = JSON.parse(fetchMock.mock.calls[0][1].body);
      expect(body.subject).toBe("Your Brandthread order BT-00001 has shipped");
      expect(body.html).toContain("https://www.ups.com/track?tracknum=1Z999AA10123456784");
      expect(body.html).toContain("Track with UPS");
      expect(body.html).toContain("1Z999AA10123456784");
    });

    it("sends a delivered email, with a report-a-problem note when the seller marked it", async () => {
      vi.stubEnv("RESEND_API_KEY", "test-key");
      const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 202 });
      vi.stubGlobal("fetch", fetchMock);

      await expect(sendOrderDeliveredEmail({
        to: "buyer@example.com", orderNumber: "BT-00001", confirmedBy: "carrier", idempotencyKey: "order-delivered/order-1",
      })).resolves.toBe(true);
      await sendOrderDeliveredEmail({
        to: "buyer@example.com", orderNumber: "BT-00002", confirmedBy: "seller", idempotencyKey: "order-delivered/order-2",
      });

      const carrier = JSON.parse(fetchMock.mock.calls[0][1].body);
      expect(carrier.subject).toBe("Your Brandthread order BT-00001 was delivered");
      expect(carrier.html).toContain("Order BT-00001 has been delivered.");
      expect(fetchMock.mock.calls[0][1].headers["Idempotency-Key"]).toBe("order-delivered/order-1");
      const seller = JSON.parse(fetchMock.mock.calls[1][1].body);
      expect(seller.html).toContain("The seller marked order BT-00002 as delivered.");
      expect(seller.html).toContain("report a problem");
    });

    it("skips the delivered email when Resend isn't configured", async () => {
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);
      await expect(sendOrderDeliveredEmail({
        to: "buyer@example.com", orderNumber: "BT-00001", confirmedBy: "carrier", idempotencyKey: "order-delivered/order-1",
      })).resolves.toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("passes stable idempotency keys to Resend", async () => {
      vi.stubEnv("RESEND_API_KEY", "test-key");
      const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 202 });
      vi.stubGlobal("fetch", fetchMock);

      const sent = await sendBrandthreadEmail({
        to: "buyer@example.com",
        subject: "Order confirmed",
        html: "<p>Confirmed</p>",
        idempotencyKey: "order-confirmation/order-1",
      });

      expect(sent).toBe(true);
      expect(fetchMock).toHaveBeenCalledWith(
        "https://api.resend.com/emails",
        expect.objectContaining({
          headers: expect.objectContaining({
            "Idempotency-Key": "order-confirmation/order-1",
          }),
        }),
      );
    });

    it("does not throw when Resend rejects a request", async () => {
      vi.stubEnv("RESEND_API_KEY", "test-key");
      const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 503 });
      vi.stubGlobal("fetch", fetchMock);

      await expect(sendBrandthreadEmail({
        to: "buyer@example.com",
        subject: "Welcome",
        html: "<p>Welcome</p>",
      })).resolves.toBe(false);
    });
  });

  describe("when neither the connector nor RESEND_API_KEY are configured", () => {
    it("skips sending, warns, and reports as not configured", async () => {
      listConnectionsMock.mockResolvedValue([]);
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);

      await expect(isBrandthreadEmailConfigured()).resolves.toBe(false);
      await expect(sendBrandthreadEmail({
        to: "buyer@example.com",
        subject: "Welcome",
        html: "<p>Welcome</p>",
      })).resolves.toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(proxyMock).not.toHaveBeenCalled();
    });

    it("skips sending when the recipient is missing, regardless of configuration", async () => {
      vi.stubEnv("RESEND_API_KEY", "test-key");
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);

      await expect(sendBrandthreadEmail({
        to: "   ",
        subject: "Welcome",
        html: "<p>Welcome</p>",
      })).resolves.toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  it("sends the payout and abandoned-cart emails through the shared Resend path", async () => {
    vi.stubEnv("RESEND_API_KEY", "re_test");
    const fetchMock = vi.fn(async (_url: unknown, _init?: unknown) => ({ ok: true, status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    expect(await sendPayoutEmail({ to: "seller@example.com", amountCents: 12345, payoutId: "po_1" })).toBe(true);
    expect(await sendAbandonedCartEmail({
      to: "buyer@example.com",
      unsubscribeUrl: "https://brandthread.app/api/public/emails/unsubscribe/test-cart",
      items: [{ productName: "Logo <Tee>", variantLabel: "M / Black", quantity: 2, priceCents: 4200 }],
      idempotencyKey: "abandoned-cart/u/2026-01-01T00",
    })).toBe(true);

    const [payout, cart] = fetchMock.mock.calls.map(([, init]) => ({
      body: JSON.parse((init as { body: string }).body),
      headers: (init as { headers: Record<string, string> }).headers,
    }));
    expect(payout.body.subject).toBe("Brandthread payout of $123.45 sent");
    expect(payout.headers["Idempotency-Key"]).toBe("payout-sent/po_1");
    expect(cart.body.html).toContain("Logo &lt;Tee&gt;");
    expect(cart.body.html).toContain("$84.00");
    expect(cart.body.html).not.toContain("Logo <Tee>");
  });
});
