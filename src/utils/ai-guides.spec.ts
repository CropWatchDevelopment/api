import express from 'express';
import request from 'supertest';
import { serveAiGuides } from './ai-guides';

describe('serveAiGuides', () => {
  const app = express();
  serveAiGuides(app);

  it.each([
    ['/plan', '# Plan for using the CropWatch API responsibly'],
    ['/llms.txt', '# CropWatch API'],
  ])('shows %s as plain text', async (address, title) => {
    const response = await request(app).get(address).expect(200);

    expect(response.headers['content-type']).toBe('text/plain; charset=utf-8');
    expect(response.headers['cache-control']).toBe('public, max-age=3600');
    expect(response.text.startsWith(title)).toBe(true);
    // Both ask for the 10 minutes.
    expect(response.text).toContain('every 10 minutes');
  });
});
