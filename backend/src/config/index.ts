import dotenv from "dotenv";
import path from "path";

// .env lives at the project root (one level above backend/)
// Works from both src/ (ts-node) and dist/ (compiled)
dotenv.config({ path: path.join(__dirname, "../../../.env") });

export function parseRateAlertRecipients(value: string): string[] {
  return [...new Set(value.split(',').map((email) => email.trim()).filter(Boolean))];
}

const SOLANA_CLUSTER: "mainnet-beta" | "devnet" =
  process.env.SOLANA_CLUSTER === "devnet" ? "devnet" : "mainnet-beta";

/** Solana JSON-RPC URL: SOLANA_RPC_URL, else Helius built from HELIUS_API_KEY. */
const SOLANA_RPC_URL =
  process.env.SOLANA_RPC_URL ||
  (process.env.HELIUS_API_KEY
    ? `https://${SOLANA_CLUSTER === "devnet" ? "devnet" : "mainnet"}.helius-rpc.com/?api-key=${process.env.HELIUS_API_KEY}`
    : "");

export const DEFAULT_USER_RATE_SPREAD = 0.01;

/** USER_RATE_SPREAD as a fraction (0.01 = 1%). Missing/invalid -> 1%. */
export function parseUserRateSpread(value: string | undefined): number {
  if (value === undefined || value.trim() === '') return DEFAULT_USER_RATE_SPREAD;
  const spread = Number(value);
  if (!Number.isFinite(spread) || spread < 0 || spread >= 1) {
    console.warn(
      `[Config] Invalid USER_RATE_SPREAD "${value}" (expected a fraction like 0.01 for 1%) — using ${DEFAULT_USER_RATE_SPREAD}`,
    );
    return DEFAULT_USER_RATE_SPREAD;
  }
  return spread;
}

export const config = {
  port: parseInt(process.env.PORT || "3500", 10),

  // Deposit Watcher configuration
  watcher: {
    enabled: process.env.WATCHER_ENABLED === "true",
    amountTolerance: parseFloat(process.env.WATCHER_AMOUNT_TOLERANCE || "0.02"),
    // Etherscan's free plan no longer covers BSC, so deposits there go undetected.
    // Until ETHERSCAN_PAID=true, new Ethereum and BSC payments are refused with a
    // pointer to other assets (services/payment-engine/availability.ts).
    etherscanPaid: process.env.ETHERSCAN_PAID === "true",
    maxSessionsPerPoll: parseInt(
      process.env.WATCHER_MAX_SESSIONS_PER_POLL || "100",
      10,
    ),

    chains: {
      bitcoin: {
        enabled: process.env.WATCHER_BITCOIN_ENABLED !== "false",
        pollingIntervalMs: parseInt(
          process.env.WATCHER_BITCOIN_POLL_MS || "60000",
          10,
        ),
        apiUrl:
          process.env.BLOCKSTREAM_API_URL || "https://blockstream.info/api",
        rateLimitMs: parseInt(
          process.env.WATCHER_BITCOIN_RATE_LIMIT_MS || "500",
          10,
        ),
      },
      ethereum: {
        enabled: process.env.WATCHER_ETHEREUM_ENABLED !== "false",
        pollingIntervalMs: parseInt(
          process.env.WATCHER_ETHEREUM_POLL_MS || "15000",
          10,
        ),
        apiKey: process.env.ETHERSCAN_API_KEY || "",
        apiUrl:
          process.env.ETHERSCAN_API_URL || "https://api.etherscan.io/v2/api",
        rateLimitMs: parseInt(
          process.env.WATCHER_ETHEREUM_RATE_LIMIT_MS || "400",
          10,
        ),
      },
      bsc: {
        enabled: process.env.WATCHER_BSC_ENABLED !== "false",
        pollingIntervalMs: parseInt(
          process.env.WATCHER_BSC_POLL_MS || "5000",
          10,
        ),
        // Etherscan V2 API uses a single endpoint for all chains - same API key works
        apiKey:
          process.env.BSCSCAN_API_KEY || process.env.ETHERSCAN_API_KEY || "",
        apiUrl:
          process.env.BSCSCAN_API_URL || "https://api.etherscan.io/v2/api",
        rateLimitMs: parseInt(
          process.env.WATCHER_BSC_RATE_LIMIT_MS || "400",
          10,
        ),
      },
      tron: {
        enabled: process.env.WATCHER_TRON_ENABLED !== "false",
        pollingIntervalMs: parseInt(
          process.env.WATCHER_TRON_POLL_MS || "5000",
          10,
        ),
        apiKey: process.env.TRONGRID_API_KEY || "",
        apiUrl: process.env.TRONGRID_API_URL || "https://api.trongrid.io",
        rateLimitMs: parseInt(
          process.env.WATCHER_TRON_RATE_LIMIT_MS || "200",
          10,
        ),
      },
      solana: {
        enabled: process.env.WATCHER_SOLANA_ENABLED !== "false",
        pollingIntervalMs: parseInt(
          process.env.WATCHER_SOLANA_POLL_MS || "5000",
          10,
        ),
        // Helius JSON-RPC (shared with the sweeper - see config.solana)
        apiKey: process.env.HELIUS_API_KEY || "",
        apiUrl: SOLANA_RPC_URL,
        rateLimitMs: parseInt(
          process.env.WATCHER_SOLANA_RATE_LIMIT_MS || "100",
          10,
        ),
      },
    },
  },

  // Solana (SOL + SPL USDC/USDT). One RPC endpoint for watcher + sweeper.
  // Helius: https://mainnet.helius-rpc.com/?api-key=KEY (built from HELIUS_API_KEY
  // unless SOLANA_RPC_URL is set). For devnet set SOLANA_CLUSTER=devnet,
  // SOLANA_RPC_URL=https://devnet.helius-rpc.com/?api-key=KEY and devnet mints.
  solana: {
    cluster: SOLANA_CLUSTER,
    rpcUrl: SOLANA_RPC_URL,
    mints: {
      USDC:
        process.env.SOLANA_USDC_MINT ||
        "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
      USDT:
        process.env.SOLANA_USDT_MINT ||
        "Es9vMFrzaCERmJrFVKQ5ExXKspsSxGJUfV2B9ykTqDDqWdn",
    },
  },

  db: {
    host: process.env.DB_HOST || process.env.host || "localhost",
    port: parseInt(process.env.DB_PORT || "3306", 10),
    user: process.env.DB_USER || process.env.user || "root",
    password: process.env.DB_PASSWORD || process.env.password || "",
    database: process.env.DB_NAME || process.env.database || "2settle",
  },

  // Primary price source (public tickers, no auth). CoinMarketCap is the fallback.
  quidax: {
    baseUrl: process.env.QUIDAX_BASE_URL || "https://openapi.quidax.io/exchange-open-api/api/v1",
  },

  coinmarketcap: {
    apiKey: process.env.COINMARKETCAP_API_KEY || "",
  },

  mongoro: {
    token: process.env.MONGORO_TOKEN || "",
    transferPin: process.env.MONGORO_TRANSFERPIN || "",
  },

  nubanApiKey: process.env.NUBAN_API_KEY || "",

  // Settlement (Fiat Payout) configuration
  settlement: {
    enabled: process.env.SETTLEMENT_ENABLED === "true",
    provider: "hyparrow" as const,
    hyparrow: {
      baseUrl:
        process.env.HYPARROW_BASE_URL ||
        "https://sandbox.hyparrow.cloud/api/v1",
      apiKey: process.env.HYPARROW_API_KEY || "",
      apiSecret: process.env.HYPARROW_API_SECRET || "",
      webhookSecret: process.env.HYPARROW_WEBHOOK_SECRET || "",
      // Hyparrow requires sender details on every transfer — this is 2Settle
      // as the business sending the payout, not the crypto payer.
      senderPhone: process.env.HYPARROW_SENDER_PHONE || "",
      senderEmail: process.env.HYPARROW_SENDER_EMAIL || "",
      senderLastname: process.env.HYPARROW_SENDER_LASTNAME || "",
      senderOthernames: process.env.HYPARROW_SENDER_OTHERNAMES || "",
      timeoutMs: parseInt(process.env.HYPARROW_TIMEOUT_MS || "30000", 10),
    },
    // Mongoro has been replaced by Hyparrow. Only its callback route remains,
    // so transfers already in flight at cutover can still report their outcome.
    mongoro: {
      webhookIps: process.env.MONGORO_WEBHOOK_IPS
        ? process.env.MONGORO_WEBHOOK_IPS.split(",").map((ip) => ip.trim())
        : [],
    },
    // Merchant-collected assets: no payout - the merchant gets a WhatsApp
    // message with the recipient's amount/account and 2Settle's profit/account.
    // Sends via the same Meta Cloud API number/token as WhatsApp OTP.
    merchantCollection: {
      whatsapp: {
        enabled: process.env.WHATSAPP_SETTLEMENT_ENABLED === "true",
        templateName:
          process.env.WHATSAPP_SETTLEMENT_TEMPLATE_NAME || "merchant_settlement",
        templateLanguage: process.env.WHATSAPP_SETTLEMENT_TEMPLATE_LANG || "en",
      },
      profitAccount: {
        bankName: process.env.PROFIT_ACCOUNT_BANK || "",
        accountNumber: process.env.PROFIT_ACCOUNT_NUMBER || "",
        accountName: process.env.PROFIT_ACCOUNT_NAME || "",
      },
    },
    telegram: {
      enabled: process.env.TELEGRAM_ALERTS_ENABLED === "true",
      botToken: process.env.TELEGRAM_BOT_TOKEN || "",
      // One or more group/chat IDs, separated by commas.
      chatId: process.env.TELEGRAM_CHAT_ID || "",
      webhookSecret: process.env.TELEGRAM_WEBHOOK_SECRET || "",
    },
  },

  // Admin configuration
  admin: {
    secret: process.env.ADMIN_SECRET || "", // Required for admin endpoints
  },

  // Fee configuration
  fees: {
    // Extra percentage charged on a payer's first transaction (e.g. 0.03 = 3%)
    firstTransactionFeeRate: parseFloat(process.env.FIRST_TRANSACTION_FEE_RATE || "0.03"),
  },

  // Rate Engine configuration
  rateAlerts: {
    enabled: process.env.RATE_ALERT_EMAIL_ENABLED === 'true',
    recipients: parseRateAlertRecipients(process.env.RATE_ALERT_EMAIL_TO || ''),
    from: process.env.RATE_ALERT_EMAIL_FROM || process.env.EMAIL_OTP_FROM || '',
    staleAfterMinutes: Number(process.env.RATE_ALERT_STALE_AFTER_MINUTES || '45'),
    checkIntervalSeconds: Number(process.env.RATE_ALERT_CHECK_INTERVAL_SECONDS || '60'),
    cooldownMinutes: Number(process.env.RATE_ALERT_COOLDOWN_MINUTES || '60'),
    // Quidax failures are emailed as a digest, at most once per this window (per process)
    quidaxDigestMinutes: Number(process.env.RATE_ALERT_QUIDAX_DIGEST_MINUTES || '5'),
    stateDirectory: process.env.RATE_ALERT_STATE_DIRECTORY || path.resolve(process.cwd(), 'logs/rate-alerts'),
  },

  rateEngine: {
    // Fraction taken off the source rate for every user-facing rate (0.01 = 1%).
    // Missing or invalid (not 0 <= x < 1) falls back to 1%.
    userSpread: parseUserRateSpread(process.env.USER_RATE_SPREAD),
    // How often the background job fetches fresh quotes from external providers (ms)
    fetchIntervalMs: parseInt(process.env.RATE_FETCH_INTERVAL_MS || '30000', 10),
    providers: {
      busha: {
        enabled: process.env.BUSHA_RATE_ENABLED === 'true',
        apiKey: process.env.BUSHA_API_KEY || '',
        apiUrl: process.env.BUSHA_API_URL || 'https://api.busha.co',
      },
      liquidramp: {
        enabled: process.env.LIQUIDRAMP_RATE_ENABLED === 'true',
        apiKey: process.env.LIQUIDRAMP_API_KEY || '',
        apiUrl: process.env.LIQUIDRAMP_API_URL || '',
      },
      anchor: {
        enabled: process.env.ANCHOR_RATE_ENABLED === 'true',
        apiKey: process.env.ANCHOR_API_KEY || '',
        apiUrl: process.env.ANCHOR_API_URL || 'https://api.anchorfis.com',
      },
    },
  },

  // Reportly (Complaint Reporting) configuration
  reportly: {
    adminWebhookUrl: process.env.REPORTLY_ADMIN_WEBHOOK_URL || "",
  },

  // HD Wallet configuration
  hdWallet: {
    enabled: process.env.HD_WALLET_ENABLED === "true",
    seedEncrypted: process.env.HD_SEED_PHRASE_ENCRYPTED || "",
    seedEncryptionKey: process.env.HD_SEED_ENCRYPTION_KEY || "",
    hotWallets: {
      bitcoin: process.env.HOT_WALLET_BITCOIN || "",
      ethereum: process.env.HOT_WALLET_ETHEREUM || "",
      tron: process.env.HOT_WALLET_TRON || "",
      solana: process.env.HOT_WALLET_SOLANA || "",
    },
  },

  // Sweeper configuration
  sweeper: {
    enabled: process.env.SWEEPER_ENABLED === "true",
    maxRetries: parseInt(process.env.SWEEPER_MAX_RETRIES || "3", 10),
    rpc: {
      ethereum: process.env.ETHEREUM_RPC_URL || "https://eth.llamarpc.com",
      bsc: process.env.BSC_RPC_URL || "https://bsc-dataseed.binance.org",
      polygon: process.env.POLYGON_RPC_URL || "",
      base: process.env.BASE_RPC_URL || "",
      solana: SOLANA_RPC_URL,
    },
    thresholds: {
      BTC: parseFloat(process.env.SWEEP_MIN_BTC || "0.0001"),
      ETH: parseFloat(process.env.SWEEP_MIN_ETH || "0.001"),
      BNB: parseFloat(process.env.SWEEP_MIN_BNB || "0.01"),
      TRX: parseFloat(process.env.SWEEP_MIN_TRX || "10"),
      SOL: parseFloat(process.env.SWEEP_MIN_SOL || "0.01"),
      USDT: parseFloat(process.env.SWEEP_MIN_USDT || "1"),
      USDC: parseFloat(process.env.SWEEP_MIN_USDC || "1"),
    },
    // Tron energy rental — rent energy instead of pre-funding TRX
    energyRental: {
      enabled: process.env.TRON_ENERGY_RENTAL_ENABLED === "true",
      energyAmount: parseInt(process.env.TRON_ENERGY_AMOUNT || "65000", 10),
      durationSec: parseInt(process.env.TRON_ENERGY_DURATION_SEC || "600", 10),
      tronsave: {
        apiKey: process.env.TRONSAVE_API_KEY || "",
        apiUrl:
          process.env.TRONSAVE_API_URL || "https://api.tronsave.io/v2",
      },
      tronzap: {
        apiKey: process.env.TRONZAP_API_KEY || "",
        apiSecret: process.env.TRONZAP_API_SECRET || "",
        apiUrl: process.env.TRONZAP_API_URL || "https://api.tronzap.com/v1",
      },
      tronenergyrent: {
        apiKey: process.env.TRONENERGYRENT_API_KEY || "",
        apiUrl:
          process.env.TRONENERGYRENT_API_URL ||
          "https://api.tronenergyrent.com",
      },
    },
  },

  // End-user authentication (phone/email/wallet/Google login for the app)
  auth: {
    jwt: {
      accessSecret: process.env.JWT_ACCESS_SECRET || "",
      accessExpiresInSec: parseInt(
        process.env.JWT_ACCESS_EXPIRES_IN_SEC || "900",
        10,
      ), // 15 minutes
      refreshExpiresInDays: parseInt(
        process.env.JWT_REFRESH_EXPIRES_IN_DAYS || "30",
        10,
      ),
    },

    otp: {
      codeLength: parseInt(process.env.OTP_CODE_LENGTH || "6", 10),
      expiresInSec: parseInt(process.env.OTP_EXPIRES_IN_SEC || "300", 10), // 5 minutes
      resendCooldownSec: parseInt(
        process.env.OTP_RESEND_COOLDOWN_SEC || "60",
        10,
      ),
      maxAttempts: parseInt(process.env.OTP_MAX_ATTEMPTS || "5", 10),
    },

    email: {
      enabled: process.env.EMAIL_OTP_ENABLED === "true",
      smtpHost: process.env.SMTP_HOST || "",
      smtpPort: parseInt(process.env.SMTP_PORT || "587", 10),
      smtpUser: process.env.SMTP_USER || "",
      smtpPassword: process.env.SMTP_PASSWORD || "",
      fromAddress: process.env.EMAIL_OTP_FROM || "no-reply@2settle.com",
    },

    sms: {
      enabled: process.env.SMS_OTP_ENABLED === "true",
      // "generic" (bring-your-own HTTP gateway), "africastalking", "sendchamp", or "twilio"
      provider: process.env.SMS_PROVIDER || "generic",
      senderId: process.env.SMS_SENDER_ID || "2Settle",

      // Generic HTTP gateway - point this at whichever SMS provider you use.
      // gatewayUrl receives a POST with { to, message, senderId } as JSON,
      // Authorization: Bearer <apiKey>.
      gatewayUrl: process.env.SMS_GATEWAY_URL || "",
      apiKey: process.env.SMS_GATEWAY_API_KEY || "",

      africastalking: {
        apiKey: process.env.AFRICASTALKING_API_KEY || "",
        username: process.env.AFRICASTALKING_USERNAME || "",
        baseUrl:
          process.env.AFRICASTALKING_BASE_URL ||
          "https://api.africastalking.com/version1/messaging",
      },

      sendchamp: {
        apiKey: process.env.SENDCHAMP_API_KEY || "",
        senderName: process.env.SENDCHAMP_SENDER_NAME || "2Settle",
        // "dnd" (default, delivers to Do-Not-Disturb lines in Nigeria),
        // "non_dnd", or "international"
        route: process.env.SENDCHAMP_ROUTE || "dnd",
        baseUrl:
          process.env.SENDCHAMP_BASE_URL || "https://api.sendchamp.com/api/v1",
      },

      twilio: {
        accountSid: process.env.TWILIO_ACCOUNT_SID || "",
        authToken: process.env.TWILIO_AUTH_TOKEN || "",
        // Optional - an API Key (SK...) + secret is used instead of the
        // Auth Token when set.
        apiKeySid: process.env.TWILIO_API_KEY_SID || "",
        apiKeySecret: process.env.TWILIO_API_KEY_SECRET || "",
        // Sender: a Messaging Service SID (MG..., preferred) or a single
        // Twilio number / alphanumeric sender ID in TWILIO_FROM.
        messagingServiceSid: process.env.TWILIO_MESSAGING_SERVICE_SID || "",
        from: process.env.TWILIO_FROM || "",
        baseUrl:
          process.env.TWILIO_BASE_URL || "https://api.twilio.com/2010-04-01",
      },
    },

    // WhatsApp OTP via Meta's Cloud API directly (no BSP). Business-initiated,
    // so it uses an approved Authentication template - billed per message by Meta.
    whatsapp: {
      enabled: process.env.WHATSAPP_OTP_ENABLED === "true",
      phoneNumberId: process.env.WHATSAPP_PHONE_NUMBER_ID || "",
      // System User token with whatsapp_business_messaging
      accessToken: process.env.WHATSAPP_ACCESS_TOKEN || "",
      templateName: process.env.WHATSAPP_OTP_TEMPLATE_NAME || "login_code",
      templateLanguage: process.env.WHATSAPP_OTP_TEMPLATE_LANG || "en",
      graphVersion: process.env.WHATSAPP_GRAPH_VERSION || "v21.0",
      baseUrl:
        process.env.WHATSAPP_GRAPH_BASE_URL || "https://graph.facebook.com",
      // Inbound webhooks (merchant replies to settlement instructions are
      // forwarded to Telegram). App secret: App settings -> Basic; signs
      // every webhook (X-Hub-Signature-256). Verify token: any random string,
      // also entered in the app's WhatsApp webhook configuration.
      appSecret: process.env.WHATSAPP_APP_SECRET || "",
      webhookVerifyToken: process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN || "",
    },

    google: {
      // Comma-separated for multi-platform support (web/iOS/Android each get
      // their own OAuth client ID from Google, but all issue tokens your
      // backend must accept).
      clientIds: (process.env.GOOGLE_CLIENT_ID || "")
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean),
    },

    wallet: {
      nonceExpiresInSec: parseInt(
        process.env.WALLET_NONCE_EXPIRES_IN_SEC || "300",
        10,
      ), // 5 minutes
      messageStatement:
        process.env.WALLET_SIGN_MESSAGE || "Sign in to 2Settle",
    },
  },

  // Security configuration
  security: {
    // HMAC signature settings
    hmac: {
      algorithm: "sha256",
      timestampToleranceMs: parseInt(
        process.env.HMAC_TIMESTAMP_TOLERANCE_MS || "300000",
        10,
      ), // 5 minutes
    },

    // Rate limiting settings
    rateLimit: {
      enabled: process.env.RATE_LIMIT_ENABLED !== "false",
      standard: {
        windowMs: parseInt(
          process.env.RATE_LIMIT_STANDARD_WINDOW_MS || "60000",
          10,
        ), // 1 minute
        maxRequests: parseInt(process.env.RATE_LIMIT_STANDARD_MAX || "100", 10),
      },
      premium: {
        windowMs: parseInt(
          process.env.RATE_LIMIT_PREMIUM_WINDOW_MS || "60000",
          10,
        ),
        maxRequests: parseInt(process.env.RATE_LIMIT_PREMIUM_MAX || "1000", 10),
      },
      unlimited: {
        windowMs: parseInt(
          process.env.RATE_LIMIT_UNLIMITED_WINDOW_MS || "60000",
          10,
        ),
        maxRequests: parseInt(
          process.env.RATE_LIMIT_UNLIMITED_MAX || "10000",
          10,
        ),
      },
    },

    // IP whitelisting settings
    ipWhitelist: {
      enabled: process.env.IP_WHITELIST_ENABLED !== "false",
    },

    // Audit logging settings
    audit: {
      enabled: process.env.AUDIT_LOG_ENABLED !== "false",
      logRequestBody: process.env.AUDIT_LOG_REQUEST_BODY === "true", // Default false for security
      retentionDays: parseInt(process.env.AUDIT_LOG_RETENTION_DAYS || "90", 10),
    },

    // Paths that don't require HMAC authentication
    // (admin routes use separate Bearer token auth, webhooks use provider signatures)
    publicPaths: [
      "/",
      "/v1/health",
      "/v1/rate/*",
      "/v1/banks/list",
      "/v1/admin/*",
      "/v1/webhooks/*",
      "/v1/auth/*",
      "/v1/users/*",
      "/v1/payments/:reference",
      "/v1/reports/lookup",
      "/v1/reports/:reportId",
    ],
  },
};

export default config;
