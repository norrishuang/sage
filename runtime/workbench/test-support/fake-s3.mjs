// In-memory S3 client for GetObject and conditional PutObject, enough for the Workbench state stores.
export function fakeS3() {
  const objects = new Map();
  let tag = 0;
  const client = {
    objects,
    calls: [],
    failure: null,
    // Runs before each command; may throw or change the store to simulate a concurrent writer.
    before: null,
    async send(command) {
      const { input } = command;
      const name = command.constructor.name;
      client.calls.push({ name, key: input.Key });
      await client.before?.(name, input);
      if (client.failure) throw client.failure;
      if (name === 'GetObjectCommand') {
        const object = objects.get(input.Key);
        if (!object) throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey', $metadata: { httpStatusCode: 404 } });
        return { ETag: object.etag, Body: { transformToString: async () => object.body,
          transformToByteArray: async () => Buffer.from(object.body) } };
      }
      if (name === 'PutObjectCommand') {
        const existing = objects.get(input.Key);
        if ((input.IfNoneMatch === '*' && existing) || (input.IfMatch !== undefined && existing?.etag !== input.IfMatch)) {
          throw Object.assign(new Error('PreconditionFailed'), { name: 'PreconditionFailed', $metadata: { httpStatusCode: 412 } });
        }
        const etag = '"' + ++tag + '"';
        objects.set(input.Key, { body: String(input.Body), etag, contentType: input.ContentType });
        return { ETag: etag };
      }
      throw new Error('Unsupported S3 command ' + name);
    }
  };
  return client;
}
