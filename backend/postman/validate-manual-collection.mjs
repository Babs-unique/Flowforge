import { readFile } from 'node:fs/promises';

const collectionPath = new URL(
  './FlowForge Manual API.postman_collection.json',
  import.meta.url,
);
const environmentPath = new URL(
  '../test-data/manual-api.postman_environment.json',
  import.meta.url,
);
const collection = JSON.parse(await readFile(collectionPath, 'utf8'));
const environment = JSON.parse(await readFile(environmentPath, 'utf8'));
const collectionVariables = new Set(
  (collection.variable ?? []).map(({ key }) => key),
);
const environmentVariables = new Set(
  (environment.values ?? [])
    .filter(({ enabled }) => enabled)
    .map(({ key }) => key),
);
const requests = [];

// Walk nested folders in runner order so collection structure and request
// scripts are validated without needing a live API or Postman desktop session.
function collectRequests(items) {
  for (const item of items) {
    if (item.request) requests.push(item);
    if (item.item) collectRequests(item.item);
  }
}

collectRequests(collection.item ?? []);
const errors = [];
for (const item of requests) {
  const { method, url, body } = item.request;
  const rawUrl = typeof url === 'string' ? url : url?.raw;
  if (!method || !rawUrl) {
    errors.push(`${item.name}: missing method or URL`);
    continue;
  }

  const unresolvedVariables = new Set(
    [...`${rawUrl}\n${body?.raw ?? ''}`.matchAll(/\{\{([^}]+)}}/g)].map(
      ([, key]) => key,
    ),
  );
  for (const key of unresolvedVariables) {
    if (!collectionVariables.has(key) && !environmentVariables.has(key)) {
      errors.push(`${item.name}: undefined Postman variable {{${key}}}`);
    }
  }

  const testEvent = item.event?.find(({ listen }) => listen === 'test');
  if (!testEvent?.script?.exec?.length) {
    errors.push(`${item.name}: missing test script`);
  }

  for (const event of item.event ?? []) {
    try {
      new Function((event.script?.exec ?? []).join('\n'));
    } catch (error) {
      errors.push(`${item.name}: invalid ${event.listen} script: ${error}`);
    }
  }
}

if (errors.length > 0) {
  console.error(errors.join('\n'));
  process.exitCode = 1;
} else {
  console.log(
    `Validated ${requests.length} Postman requests and their scripts/variables.`,
  );
}
