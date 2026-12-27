import type { Express, Request, Response } from 'express';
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
    expressApp.get(address, (_req: Request, res: Response) => {
      res.type('text/plain; charset=utf-8');
      res.sendFile(join(process.cwd(), file), { maxAge: '1h' });
    });
  }
}
