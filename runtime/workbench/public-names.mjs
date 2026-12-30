// The API calls a business domain a Context. Stored records keep their domainId keys, so responses and audit
// records rename those keys on the way out.
const names = { domainId: 'contextId', domainName: 'contextName' };

export function publicNames(value) {
  if (Array.isArray(value)) return value.map(publicNames);
  if (!value || typeof value !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) =>
    [Object.hasOwn(names, key) ? names[key] : key, publicNames(item)]));
}
