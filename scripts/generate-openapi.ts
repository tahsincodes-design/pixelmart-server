import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { buildOpenApiDocument } from '../src/openapi.js';

const outputPath = fileURLToPath(new URL('../openapi.json', import.meta.url));

await writeFile(
  outputPath,
  `${JSON.stringify(buildOpenApiDocument(), null, 2)}\n`,
  'utf8',
);

console.log(`Wrote OpenAPI 3.1 contract to ${outputPath}`);
