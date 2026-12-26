// Both private processes read this value independently. It travels in one HTTP header.
export function validIngressProof(value) {
  return typeof value === "string" && /^[A-Za-z0-9_-]{32,128}$/.test(value);
}
