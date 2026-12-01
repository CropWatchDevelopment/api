import 'reflect-metadata';
import { readdirSync, statSync } from 'fs';
import { join, relative } from 'path';
import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { AUDIT_METADATA, type AuditMetadata } from './audit.decorator';

/**
 * Tripwire: every route that changes something must say how it appears in
 * the audit log — @Audit('<thing>.<verb>') — or why it does not (@NoAudit).
 * A new POST / PUT / PATCH / DELETE without either fails the build.
 */
const SRC_ROOT = join(__dirname, '..', '..');
const MUTATING = new Set<number>([
  RequestMethod.POST,
  RequestMethod.PUT,
  RequestMethod.PATCH,
  RequestMethod.DELETE,
]);
const ACTION_SHAPE = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/;

function controllerFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) controllerFiles(full, out);
    else if (entry.endsWith('.controller.ts')) out.push(full);
  }
  return out;
}

interface Route {
  where: string;
  method: number;
  meta: AuditMetadata | undefined;
}

function routesOf(file: string): Route[] {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const exported = require(file) as Record<string, unknown>;
  const routes: Route[] = [];
  for (const value of Object.values(exported)) {
    if (typeof value !== 'function') continue;
    const ctor = value as new (...args: never[]) => unknown;
    const seen = new Set<string>();
    for (
      let proto = ctor.prototype as object | null;
      proto && proto !== Object.prototype;
      proto = Object.getPrototypeOf(proto) as object | null
    ) {
      for (const name of Object.getOwnPropertyNames(proto)) {
        if (name === 'constructor' || seen.has(name)) continue;
        seen.add(name);
        const handler = (proto as Record<string, unknown>)[name];
        if (typeof handler !== 'function') continue;
        if (Reflect.getMetadata(PATH_METADATA, handler) === undefined) continue;
        routes.push({
          where: `${relative(SRC_ROOT, file)} ${ctor.name}.${name}`,
          method: Reflect.getMetadata(METHOD_METADATA, handler) as number,
          meta: Reflect.getMetadata(AUDIT_METADATA, handler) as
            | AuditMetadata
            | undefined,
        });
      }
    }
  }
  return routes;
}

describe('audit coverage', () => {
  const routes = controllerFiles(SRC_ROOT).flatMap(routesOf);

  it('finds the controllers', () => {
    expect(
      routes.filter((route) => MUTATING.has(route.method)).length,
    ).toBeGreaterThan(70);
  });

  it('every mutating route has @Audit or @NoAudit', () => {
    const missing = routes
      .filter((route) => MUTATING.has(route.method) && !route.meta)
      .map((route) => route.where);
    expect(missing).toEqual([]);
  });

  it('action names read <thing>.<verb> and @NoAudit gives a reason', () => {
    const bad = routes
      .filter(
        (route) =>
          route.meta &&
          (route.meta.skipReason !== undefined
            ? route.meta.skipReason.trim().length < 10
            : !ACTION_SHAPE.test(route.meta.action ?? '')),
      )
      .map((route) => route.where);
    expect(bad).toEqual([]);
  });
});
