import { execFileSync } from 'node:child_process';

const profile = process.env.AWS_PROFILE ?? 'cn';
const region = process.env.AWS_REGION ?? 'cn-northwest-1';
if (!['cn-northwest-1', 'cn-north-1'].includes(region)) throw new Error('Select an AWS China region.');

function aws(...args) {
  const output = execFileSync('aws', [...args, '--profile', profile, '--region', region, '--output', 'json'],
    { encoding: 'utf8', timeout: 45_000 }).trim();
  return output ? JSON.parse(output) : undefined;
}

function outputs(stack) {
  const raw = aws('cloudformation', 'describe-stacks', '--stack-name', stack).Stacks[0].Outputs;
  return Object.fromEntries(raw.map(({ OutputKey, OutputValue }) => [OutputKey, OutputValue]));
}

const { Account } = aws('sts', 'get-caller-identity');
const { DatabaseName } = outputs('SageData');
const { OntopQueryRoleArn } = outputs('SageRuntime');
if (!OntopQueryRoleArn?.startsWith('arn:aws-cn:iam::' + Account + ':role/')) {
  throw new Error('SageRuntime must export the Ontop query role in this account.');
}
for (const name of ['inventory_snapshot', 'bill_of_materials', 'supplier_qualification', 'supplier_quote']) {
  aws('lakeformation', 'grant-permissions', '--principal', JSON.stringify({ DataLakePrincipalIdentifier: OntopQueryRoleArn }),
    '--resource', JSON.stringify({ Table: { CatalogId: Account, DatabaseName, Name: name } }),
    '--permissions', 'SELECT');
  console.log('Granted Ontop SELECT on', DatabaseName + '.' + name);
}
