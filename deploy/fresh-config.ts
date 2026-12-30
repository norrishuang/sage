import type { Construct } from 'constructs';

// Names, DNS names and limits of a production deployment. bin/production.ts sets the context values.

export function demoSeeding(scope: Construct): boolean {
  return scope.node.tryGetContext('sageDemoSeeding') === true;
}

export function athenaScanLimit(scope: Construct): number {
  return scope.node.getContext('sageProductionScanLimit');
}

export function freshNamespace(scope: Construct): string {
  return scope.node.getContext('sageFreshNamespace');
}

export function freshName(scope: Construct, legacy: string, separator = '-'): string {
  return freshNamespace(scope).replaceAll('-', separator) + separator + legacy;
}

export function freshDns(scope: Construct, legacy: string): string {
  return legacy.replace(/sage\.internal$/, freshNamespace(scope) + '.sage.internal');
}
