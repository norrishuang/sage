const region = process.env.AWS_REGION || 'cn-northwest-1';
if (!['cn-northwest-1', 'cn-north-1'].includes(region)) {
  throw new Error('Select an AWS China region for the SAGE Cube lab.');
}

module.exports = {
  driverFactory: () => ({
    type: 'athena',
    region,
    database: 'replenishment_poc',
    schema: 'replenishment_poc',
    catalog: 'AwsDataCatalog',
    workGroup: process.env.SAGE_CUBE_WORKGROUP || 'sage-seed',
  }),
  telemetry: false,
  scheduledRefreshTimer: false,
  queryRewrite: (query) => {
    // The localhost lab stands in for the factory scope an authenticated service would supply.
    query.filters ??= [];
    query.filters.push({ member: 'inventory.plant', operator: 'equals', values: ['EAST'] });
    return query;
  },
};
