import type { Express, Request, Response } from 'express';
import { readFileSync } from 'fs';
import { join } from 'path';

/** The texts for AIs and developers who connect to the API, by address. */
const GUIDES = {
  '/llms.txt': 'llms.txt',
  '/plan': join('static', 'plan.md'),
};

/**
 * Serves the guides as plain text, which browsers show instead of download.
 * Every other unknown address answers with the start page.
 */
export function serveAiGuides(expressApp: Express): void {
  for (const [address, file] of Object.entries(GUIDES)) {
    // Read once, so that a visit never touches the disk.
    const text = readFileSync(join(process.cwd(), file), 'utf8');
    expressApp.get(address, (_req: Request, res: Response) => {
      res.type('text/plain; charset=utf-8');
      res.set('Cache-Control', 'public, max-age=3600');
      res.send(text);
    });
  }
}
