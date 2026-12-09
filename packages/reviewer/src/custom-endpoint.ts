const PUBLIC_DOMAIN =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/;

const PRIVATE_SUFFIX =
  /(?:^|\.)(localhost|local|internal|lan|home\.arpa|onion)$/;

export const normalizeCustomEndpoint = (raw: string): string | undefined => {
  const input = raw.trim();

  if (
    input.length > 500 ||
    !/^https:\/\/[^/?#@]+(?:\/[^?#]*)?$/i.test(input) ||
    /[\s\\]/.test(input) ||
    Array.from(input).some(
      (char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127,
    )
  ) {
    return undefined;
  }

  try {
    const url = new URL(input);
    const { hostname } = url;

    if (
      url.port !== "" ||
      url.username !== "" ||
      url.password !== "" ||
      hostname.length > 253 ||
      !PUBLIC_DOMAIN.test(hostname) ||
      PRIVATE_SUFFIX.test(hostname)
    ) {
      return undefined;
    }

    return url.origin + url.pathname.replace(/\/+$/, "");
  } catch {
    return undefined;
  }
};
