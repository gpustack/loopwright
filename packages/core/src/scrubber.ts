const GENERIC_SECRET_PATTERNS: readonly RegExp[] = Object.freeze([
  /gh[pousr]_[A-Za-z0-9]{20,}/g,
  /github_pat_[A-Za-z0-9_]{20,}/g,
  /-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY-----/g,
  /sk-(?:ant-|proj-)[A-Za-z0-9_-]{20,}/g,
  /(?<![0-9A-Za-z])AKIA[0-9A-Z]{16}(?![0-9A-Za-z])/g,
  /TYPESAFE_API_KEY/g,
  /OPENAI_API_KEY/g,
  /ANTHROPIC_API_KEY/g,
  /STARTLUX_API_KEY/g,
  /PERPLEXITY_API_KEY/g,
  /CLOUDFLARE_API_TOKEN/g,
  /LIQUID_API_KEY/g,
  /AZURE_API_KEY/g,
  /MICROSOFT_DECISION_API_KEY/g,
  /AWS_SECRET_ACCESS_KEY/g,
]);
const MIN_FORM_LENGTH = 8;
/** Trailing-boundary matcher for generic token formats cut mid-token at a capture limit. */
const TRAILING_GENERIC_SECRET_PATTERN =
  /(?:gh[pousr]_[A-Za-z0-9]*|github_pat_[A-Za-z0-9_]*|sk-(?:ant-|proj-)[A-Za-z0-9_-]*|(?<![0-9A-Za-z])AKIA[0-9A-Z]{4,}|-----BEGIN (?:(?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY(?:-{0,5})?)?)$/;

/**
 * Decision-neutral credential tracker: registers secret material in raw, JSON-escaped, URL-encoded, and
 * base64 forms and reports or replaces every form plus generic token patterns. It never throws; callers
 * decide how to treat detected secrets.
 */
export class SecretScrubber {
  readonly #forms = new Set<string>();

  register(secret: string): void {
    if (typeof secret !== 'string' || secret.length === 0) return;
    const jsonEscaped = JSON.stringify(secret).slice(1, -1);
    const forms = [
      secret,
      jsonEscaped,
      jsonEscaped.replaceAll('/', '\\/'),
      Buffer.from(secret, 'utf8').toString('base64'),
    ];
    try {
      forms.push(encodeURIComponent(secret));
    } catch {
      // Ignore lone-surrogate URIError on untrusted standalone inputs.
    }
    for (const form of forms) {
      if (form.length >= MIN_FORM_LENGTH) this.#forms.add(form);
    }
  }

  /** Replace every tracked credential form and generic token pattern with `[scrubbed]`. */
  scrub(text: string): string {
    let output = text;
    for (const form of this.#forms) {
      output = output.split(form).join('[scrubbed]');
    }
    for (const pattern of GENERIC_SECRET_PATTERNS) {
      output = output.replace(new RegExp(pattern.source, 'g'), '[scrubbed]');
    }
    return output;
  }

  /**
   * Like `scrub`, plus replaces the longest trailing prefix (length `>= 8`, strictly shorter than
   * the full form) of any registered credential form and any trailing partial generic token format
   * cut mid-token at a truncation boundary.
   */
  scrubTruncated(value: string): string {
    let output = this.scrub(value);
    if (this.#forms.size > 0 && output.length >= MIN_FORM_LENGTH) {
      let longestPrefix = 0;
      for (const form of this.#forms) {
        const maxLen = Math.min(form.length - 1, output.length);
        for (let len = maxLen; len >= MIN_FORM_LENGTH && len > longestPrefix; len--) {
          if (output.endsWith(form.slice(0, len))) {
            longestPrefix = len;
            break;
          }
        }
      }
      if (longestPrefix > 0) {
        output = output.slice(0, output.length - longestPrefix) + '[scrubbed]';
      }
    }
    return output.replace(TRAILING_GENERIC_SECRET_PATTERN, '[scrubbed]');
  }

  /** Return true when any tracked credential form or generic token pattern appears in the value. */
  containsSecret(value: string): boolean {
    for (const form of this.#forms) {
      if (value.includes(form)) return true;
    }
    for (const pattern of GENERIC_SECRET_PATTERNS) {
      if (new RegExp(pattern.source).test(value)) return true;
    }
    return false;
  }
}
