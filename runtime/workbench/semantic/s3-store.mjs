// Versioned S3 state of one Context with conditional writes, and immutable JSON artifacts beside it.
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';

const isConditionalFailure = error => [409, 412].includes(error?.$metadata?.httpStatusCode);

// Keys: <prefix>/<domainId>/<plant>/state.json and <prefix>/<domainId>/<plant>/<kind>/<id>.json.
export function createS3Store({ bucket, prefix, initialState, client = new S3Client({ maxAttempts: 2 }) }) {
  const stateKey = ({ domainId, plant }) => prefix + '/' + domainId + '/' + plant + '/state.json';
  const artifactKey = ({ domainId, plant }, kind, id) => prefix + '/' + domainId + '/' + plant + '/' + kind + '/' + id + '.json';

  async function read(key) {
    const response = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }), {
      abortSignal: AbortSignal.timeout(5000)
    });
    return { value: await response.Body.transformToString(), etag: response.ETag };
  }

  async function write(key, value, condition) {
    try {
      await client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: value,
        ContentType: 'application/json', ...condition }), { abortSignal: AbortSignal.timeout(5000) });
      return true;
    } catch (error) {
      if (isConditionalFailure(error)) return false;
      throw error;
    }
  }

  return {
    async load(scope) {
      const key = stateKey(scope);
      let data;
      try {
        data = await read(key);
      } catch (error) {
        if (![403, 404].includes(error?.$metadata?.httpStatusCode)) throw error;
        // A missing S3 object can return 403 when the role lacks ListBucket.
        await write(key, JSON.stringify(initialState(scope)), { IfNoneMatch: '*' });
        data = await read(key);
      }
      if (!data.etag) throw new Error('Missing state ETag');
      return { state: JSON.parse(data.value), etag: data.etag };
    },
    save: (scope, etag, state) => write(stateKey(scope), JSON.stringify(state), { IfMatch: etag }),
    async putArtifact(scope, kind, id, value, { keepFirst = false } = {}) {
      const key = artifactKey(scope, kind, id);
      for (let attempt = 0; attempt < 3; attempt++) {
        if (await write(key, value, { IfNoneMatch: '*' })) return value;
        // A competing write may have created this immutable object.
        try {
          const existing = (await read(key)).value;
          if (keepFirst || existing === value) return existing;
          throw new Error('Immutable object contents differ');
        } catch (error) {
          if (![403, 404].includes(error?.$metadata?.httpStatusCode)) throw error;
        }
      }
      throw new Error('Immutable object write did not settle');
    },
    async getArtifact(scope, kind, id, { missing = false } = {}) {
      try {
        return (await read(artifactKey(scope, kind, id))).value;
      } catch (error) {
        if (missing && [403, 404].includes(error?.$metadata?.httpStatusCode)) return null;
        throw error;
      }
    }
  };
}
