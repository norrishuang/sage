import { aws_ecs as ecs, aws_ecr_assets as assets, IgnoreMode } from 'aws-cdk-lib';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));

export function workbenchImage(): ecs.ContainerImage {
  const allowRoot = new Set(['runtime', 'deploy', 'fixtures', 'docs']);
  return ecs.ContainerImage.fromAsset(root, {
    file: 'deploy/workbench-image/Dockerfile',
    platform: assets.Platform.LINUX_AMD64,
    ignoreMode: IgnoreMode.DOCKER,
    exclude: [
      ...readdirSync(root).filter(entry => !allowRoot.has(entry)),
      'runtime/*', '!runtime/workbench', 'runtime/workbench/node_modules', 'runtime/workbench/**/*.test.mjs',
      'runtime/workbench/test-support',
      'deploy/*', '!deploy/workbench-image',
      'docs/*', '!docs/guide',
      'fixtures/*', '!fixtures/demo', 'fixtures/demo/*', '!fixtures/demo/replenishment',
      'fixtures/demo/replenishment/*', '!fixtures/demo/replenishment/semantic-model.json', '!fixtures/demo/replenishment/sop',
      'fixtures/demo/replenishment/sop/*', '!fixtures/demo/replenishment/sop/expedited-replenishment.txt',
    ],
  });
}
