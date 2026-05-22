import express from "express";
import crypto from "crypto";
import { Resend } from "resend";
import dotenv from "dotenv";

dotenv.config();

const app = express();
const resend = new Resend(process.env.RESEND_API_KEY);

const SHOP = process.env.SHOPIFY_SHOP;
const TOKEN = process.env.SHOPIFY_ADMIN_TOKEN;
const WEBHOOK_SECRET = process.env.SHOPIFY_WEBHOOK_SECRET;

const API_VERSION = process.env.SHOPIFY_API_VERSION || "2025-01";
const VOUCHER_AMOUNT = Number(process.env.VOUCHER_AMOUNT || 80);
const VOUCHER_PREFIX = process.env.VOUCHER_PREFIX || "V80";
const METAFIELD_NAMESPACE = process.env.VOUCHER_METAFIELD_NAMESPACE || "custom";
const METAFIELD_KEY = process.env.VOUCHER_METAFIELD_KEY || "voucherEligible";

function verifyShopifyWebhook(req) {
  const hmac = req.get("X-Shopify-Hmac-Sha256");
  const digest = crypto
    .createHmac("sha256", WEBHOOK_SECRET)
    .update(req.body, "utf8")
    .digest("base64");

  return crypto.timingSafeEqual(Buffer.from(hmac || ""), Buffer.from(digest));
}

async function shopifyFetch(path, options = {}) {
  const res = await fetch(`https://${SHOP}/admin/api/${API_VERSION}${path}`, {
    ...options,
    headers: {
      "X-Shopify-Access-Token": TOKEN,
      "Content-Type": "application/json",
      ...(options.headers || {}),
    },
  });

  const data = await res.json().catch(() => ({}));

  if (!res.ok) {
    throw new Error(JSON.stringify(data));
  }

  return data;
}

async function variantHasVoucherMetafield(variantId) {
  const data = await shopifyFetch(
    `/variants/${variantId}/metafields.json?namespace=${METAFIELD_NAMESPACE}&key=${METAFIELD_KEY}`,
  );

  const metafield = data.metafields?.[0];
  if (!metafield) return false;

  return metafield.value === true || metafield.value === "true";
}

async function createDiscountCode(email, orderName) {
  const code = `${VOUCHER_PREFIX}-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;

  const priceRuleData = await shopifyFetch(`/price_rules.json`, {
    method: "POST",
    body: JSON.stringify({
      price_rule: {
        title: `Voucher ${code} - ${orderName}`,
        target_type: "line_item",
        target_selection: "all",
        allocation_method: "across",
        value_type: "fixed_amount",
        value: `-${VOUCHER_AMOUNT}`,
        customer_selection: "all",
        usage_limit: 1,
        once_per_customer: false,
        starts_at: new Date().toISOString(),
      },
    }),
  });

  const priceRuleId = priceRuleData.price_rule.id;

  await shopifyFetch(`/price_rules/${priceRuleId}/discount_codes.json`, {
    method: "POST",
    body: JSON.stringify({
      discount_code: {
        code,
      },
    }),
  });

  return code;
}

async function tagOrder(order) {
  const existingTags = order.tags
    ? order.tags.split(",").map((t) => t.trim())
    : [];

  if (!existingTags.includes("voucher-issued")) {
    existingTags.push("voucher-issued");
  }

  await shopifyFetch(`/orders/${order.id}.json`, {
    method: "PUT",
    body: JSON.stringify({
      order: {
        id: order.id,
        tags: existingTags.join(", "),
      },
    }),
  });
}

async function sendVoucherEmail(email, code, orderName) {
  await resend.emails.send({
    from: process.env.RESEND_FROM,
    to: email,
    subject: `Your ${VOUCHER_AMOUNT} JD voucher from eStore`,
    html: `
      <h2>Thank you for your order ${orderName}</h2>
      <p>Your voucher code is:</p>
      <h1>${code}</h1>
      <p>This code can be used once only.</p>
      <p>eStore Jordan</p>
    `,
  });
}

app.post(
  "/webhooks/orders-paid",
  express.raw({ type: "application/json" }),
  async (req, res) => {
    try {
      if (!verifyShopifyWebhook(req)) {
        return res.status(401).send("Invalid webhook signature");
      }

      const order = JSON.parse(req.body.toString());

      if (order.tags?.includes("voucher-issued")) {
        return res.status(200).send("Voucher already issued");
      }

      const customerEmail = order.email || order.customer?.email;
      if (!customerEmail) {
        return res.status(200).send("No customer email");
      }

      const variantIds = order.line_items
        .map((item) => item.variant_id)
        .filter(Boolean);

      let isEligible = false;

      for (const variantId of variantIds) {
        const eligible = await variantHasVoucherMetafield(variantId);
        if (eligible) {
          isEligible = true;
          break;
        }
      }

      if (!isEligible) {
        return res.status(200).send("Order not eligible");
      }

      const code = await createDiscountCode(customerEmail, order.name);
      await sendVoucherEmail(customerEmail, code, order.name);
      await tagOrder(order);

      return res.status(200).send("Voucher issued");
    } catch (error) {
      console.error("Webhook error:", error.message);
      return res.status(500).send("Webhook error");
    }
  },
);

app.get("/", (req, res) => {
  res.send("eStore voucher server is running");
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
