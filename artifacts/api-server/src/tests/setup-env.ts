/**
 * Deterministic test environment: unit tests must not depend on Replit
 * secrets. Real values (if present) win; these are placeholders only.
 */
const TEST_SECRET = "test-secret-not-for-production-0123456789abcdef";
process.env.JWT_SECRET ||= TEST_SECRET;
process.env.SESSION_SECRET ||= TEST_SECRET;
process.env.AI_INTEGRATIONS_OPENAI_BASE_URL ||= "http://127.0.0.1:9/openai-disabled-in-tests";
process.env.AI_INTEGRATIONS_OPENAI_API_KEY ||= "test-key";
process.env.OPENAI_API_KEY ||= "test-key";
