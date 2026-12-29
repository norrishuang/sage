// Chooses the AWS identity that reads data for a caller. Members of an access group use the role of that group with
// their own SourceIdentity, so Lake Formation applies the group's permissions and CloudTrail names the user.
import { createHash } from 'node:crypto';
import { AthenaClient } from '@aws-sdk/client-athena';
import { AssumeRoleCommand, STSClient } from '@aws-sdk/client-sts';
import { fail, SageError } from '../errors.mjs';
import { permits } from './identity.mjs';

const refreshMs = 2 * 60_000;
const maxClients = 500;
const stsTimeoutMs = 10_000;

export function createDataAccess({ groups, region, sts = new STSClient({ region, maxAttempts: 2 }), sessionSeconds = 900,
  now = Date.now, clientFor = credentials => new AthenaClient({ region, credentials, maxAttempts: 2 }) }) {
  const clients = new Map();
  const asks = (grants, domainId) => grants.filter(grant => grant.domainId === domainId && permits(grant, 'ask'));

  // current: the access groups with their effective grants (static plus managed) for this request.
  function resolve(identity, domainId, current = groups) {
    const matched = current.filter(({ id, grants }) => identity.accessGroups.includes(id) && asks(grants, domainId).length);
    if (matched.length > 1) {
      throw Object.assign(new SageError('ACCESS_AMBIGUOUS'), { groups: matched.map(({ id }) => id).sort() });
    }
    if (matched.length) {
      const [{ id: groupId, grants, roleArn, workgroup }] = matched;
      return { mode: 'group', groupId, roleArn, workgroup,
        plants: [...new Set(asks(grants, domainId).flatMap(({ plants }) => plants))] };
    }
    // No group grants ask here, so any remaining ask grant comes from a subject binding.
    if (!asks(identity.grants, domainId).length) fail('FORBIDDEN');
    return { mode: 'service' };
  }

  async function assume({ RoleArn, SourceIdentity, RoleSessionName, groupId }) {
    try {
      const { Credentials } = await sts.send(new AssumeRoleCommand({
        RoleArn, RoleSessionName, SourceIdentity, DurationSeconds: sessionSeconds,
        Tags: [{ Key: 'sage:group', Value: groupId }]
      }), { abortSignal: AbortSignal.timeout(stsTimeoutMs) });
      const { AccessKeyId: accessKeyId, SecretAccessKey: secretAccessKey, SessionToken: sessionToken, Expiration } = Credentials;
      const expiresAt = new Date(Expiration).getTime();
      if (!accessKeyId || !secretAccessKey || !sessionToken || !(expiresAt > now())) fail('ACCESS_UNAVAILABLE');
      return { client: clientFor({ accessKeyId, secretAccessKey, sessionToken, expiration: new Date(expiresAt) }), expiresAt };
    } catch {
      // STS messages name the account and role.
      fail('ACCESS_UNAVAILABLE');
    }
  }

  async function athenaFor({ issuer, subject }, { mode, groupId, roleArn }) {
    if (mode !== 'group') fail('ACCESS_UNAVAILABLE');
    const digest = createHash('sha256').update(issuer + subject).digest('hex');
    const SourceIdentity = /^[\w+=,.@-]{2,64}$/.test(subject) ? subject : 'sub-' + digest.slice(0, 40);
    const key = JSON.stringify([roleArn, groupId, SourceIdentity]);
    let entry = clients.get(key);
    if (!entry || entry.expiresAt - refreshMs <= now()) {
      // Concurrent calls share one AssumeRole request. The entry has no expiry until STS answers.
      const created = { expiresAt: Infinity };
      created.pending = assume({ RoleArn: roleArn, SourceIdentity, RoleSessionName: 'sage-' + digest.slice(0, 16), groupId })
        .then(({ client, expiresAt }) => {
          created.expiresAt = expiresAt;
          return client;
        }, error => {
          if (clients.get(key) === created) clients.delete(key);
          throw error;
        });
      clients.delete(key);
      clients.set(key, created);
      if (clients.size > maxClients) clients.delete(clients.keys().next().value);
      entry = created;
    }
    return entry.pending;
  }

  return { resolve, athenaFor };
}
