import { RemovalPolicy } from 'aws-cdk-lib';
import type { Construct } from 'constructs';

export function productionDeployment(scope: Construct): boolean {
  return scope.node.tryGetContext('sageProductionDeployment') === true;
}

// The lightweight topology has no Ontop, Cube or VocBench services.
export function lightweightDeployment(scope: Construct): boolean {
  return scope.node.tryGetContext('sageLightweightDeployment') === true;
}

export function demoSeeding(scope: Construct): boolean {
  return scope.node.tryGetContext('sageDemoSeeding') === true;
}

export function athenaScanLimit(scope: Construct, fallback: number): number {
  return productionDeployment(scope) ? scope.node.getContext('sageProductionScanLimit') : fallback;
}

export function freshNamespace(scope: Construct): string | undefined {
  return scope.node.tryGetContext('sageFreshNamespace');
}

export function freshName(scope: Construct, legacy: string, separator = '-'): string {
  const namespace = freshNamespace(scope);
  return namespace ? namespace.replaceAll('-', separator) + separator + legacy : legacy;
}

export function freshDns(scope: Construct, legacy: string): string {
  const namespace = freshNamespace(scope);
  return namespace ? legacy.replace(/sage\.internal$/, namespace + '.sage.internal') : legacy;
}

export function dataRemoval(scope: Construct): RemovalPolicy {
  return freshNamespace(scope) && !productionDeployment(scope) ? RemovalPolicy.DESTROY : RemovalPolicy.RETAIN;
}

export function bucketRemoval(scope: Construct) {
  return dataRemoval(scope) === RemovalPolicy.DESTROY
    ? { removalPolicy: RemovalPolicy.DESTROY, autoDeleteObjects: true }
    : { removalPolicy: RemovalPolicy.RETAIN };
}

export function freshTable<T extends { database: string }>(scope: Construct, table: T): T {
  return { ...table, database: freshName(scope, table.database, '_') };
}
