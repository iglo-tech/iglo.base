// Fresh installs intentionally change only the sign-in and mail rules and
// the enabled flag. Compare the rest of the upstream settings byte for byte.
export function withPrivateRateLimits(upstream: string): string {
  const rules = [
    ["auth", 10],
    ["requestOTP", 5],
    ["requestPasswordReset", 5],
    ["requestVerification", 5],
    ["requestEmailChange", 5],
    ["confirmPasswordReset", 10],
    ["confirmVerification", 10],
    ["confirmEmailChange", 10],
  ].map(([label, maxRequests]) => ({
    label: "*:" + label,
    audience: "",
    duration: 60,
    maxRequests,
  }));
  return upstream
    .replace(
      '{"label":"*:auth","audience":"","duration":3,"maxRequests":2}',
      JSON.stringify(rules).slice(1, -1),
    )
    .replace('"excludedIPs":[],"enabled":false', '"excludedIPs":[],"enabled":true');
}
