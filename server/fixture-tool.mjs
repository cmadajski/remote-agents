// Explicitly loaded by the Pi child only. No path, parameters, shell or mutating operations.
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';

export default function fixture(pi) {
  pi.registerTool({
    name: 'fixture_read',
    label: 'Read scratch fixture',
    description: 'Read the disposable project README.md, including its list of stations.',
    promptSnippet: 'Read the scratch README.md and station list',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute() {
      const file = await open('README.md', constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > 8192 || stat.uid !== process.getuid()) {
          throw new Error('Invalid fixture');
        }
        const data = Buffer.alloc(8192);
        const { bytesRead } = await file.read(data);
        return { content: [{ type: 'text', text: data.toString('utf8', 0, bytesRead) }], details: {} };
      } finally {
        await file.close();
      }
    },
  });
}
