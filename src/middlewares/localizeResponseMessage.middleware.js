import { normalizeLanguage, translateText } from "../utils/translator.js";
import { timeDependency } from "../services/requestTiming.js";

/** Never hold an API response for more than this long on message translation. */
const MESSAGE_BUDGET_MS = 2500;

const translateWithinBudget = async (text, lang) => {
  let timer;
  try {
    return await Promise.race([
      translateText(text, lang),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(text), MESSAGE_BUDGET_MS);
      }),
    ]);
  } catch {
    return text;
  } finally {
    clearTimeout(timer);
  }
};

/**
 * Translate the `returnMessage` or legacy `success/message` envelope into the language the client asked
 * for. Controllers keep writing short English messages; this wrapper makes
 * them readable for non-English users without duplicating every string.
 *
 * Only JSON envelopes are touched. Payload text is handled by each module's
 * own localizer because it needs domain-specific field lists.
 */
export const localizeResponseMessage = ({ onlyErrors = false } = {}) => (req, res, next) => {
  // The translation endpoints are called on every device-side fallback; adding
  // an envelope translation there would double provider load for no benefit.
  if (req.path === "/translation" || req.path.startsWith("/translation/")) {
    return next();
  }
  const lang = normalizeLanguage(req.body?.lang || req.query?.lang || "en");
  if (lang === "en") return next();

  const originalJson = res.json.bind(res);
  res.json = (body) => {
    const field = typeof body?.returnMessage === 'string' ? 'returnMessage'
      : typeof body?.success === 'boolean' ? 'message' : null;
    if (
      field && typeof body[field] === 'string' && body[field].trim() &&
      // Modules that already localized their message can opt out.
      body.messageLanguage !== lang &&
      !(res.statusCode < 400 && res.locals?.skipSuccessMessageTranslation) &&
      (!onlyErrors || res.statusCode >= 400)
    ) {
      // Errors are swallowed so a provider outage never blocks the response.
      // Do not forward raw exceptions from legacy controllers to a provider.
      const source = res.statusCode >= 500 && (field === 'message' || res.statusCode === 500)
        ? 'Internal server error' : body[field];
      return timeDependency('message_translation', () => translateWithinBudget(source, lang)).then((message) =>
        originalJson({ ...body, [field]: message || source }),
      );
    }
    return originalJson(body);
  };
  next();
};
