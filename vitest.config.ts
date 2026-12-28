export default {
  test: {
    globalSetup: ["./test/global-setup.ts"],
    env: {
      NODE_ENV: "test",
      JWT_SECRET: "test-only-signing-secret-for-isolated-tests",
      ENCRYPTION_KEY: "00".repeat(32),
      LOG_LEVEL: process.env.TEST_LOG ?? "silent",
      MODEL_PROVIDER: "scripted",
      DATABASE_URL: process.env.TEST_DATABASE_URL ?? "postgres://anvita:anvita@localhost:5432/anvita_test",
      RATE_LIMIT_PER_MINUTE: "100000",
      SLACK_SIGNING_SECRET: "test-slack-secret",
      RAZORPAY_KEY_ID: "rzp_test_key",
      RAZORPAY_KEY_SECRET: "rzp_secret",
      RAZORPAY_WEBHOOK_SECRET: "rzp_whsec",
      STRIPE_SECRET_KEY: "sk_test_1",
      STRIPE_WEBHOOK_SECRET: "whsec_stripe",
      WEB_URL: "http://web.test",
      MEDHA_EMAIL_WEBHOOK_SECRET: "medha-hook-secret-0123456789",
      VOICE_WAIT_MS: "0",
      WORKFLOW_CHUNK_MS: "1000",
      OPS_API_TOKEN: "test-ops-token-0123456789abcdef0123456789",
    },
    // Tests share one database; run files sequentially.
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
};
