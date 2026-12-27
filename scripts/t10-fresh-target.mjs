const namespace = process.env.SAGE_FRESH_NAMESPACE;
if (namespace && !/^sage-[a-z][a-z0-9]{2,9}$/.test(namespace)) {
  throw new Error('Invalid SAGE fresh namespace.');
}
export const freshNamespace = namespace;
export const freshIdentity = namespace ? { iss: `https://${namespace}.sage.invalid`, aud: namespace } : undefined;
export const freshDatabase = name => namespace ? namespace.replaceAll('-', '_') + '_' + name : name;
export const freshStack = (suffix, original) => namespace ? namespace + '-' + suffix : original;
export const domainsTunnel = namespace ? ['scripts/t10-fresh.sh', 'tunnel', 'api'] : ['scripts/t2-ningxia.sh', 'tunnel'];
