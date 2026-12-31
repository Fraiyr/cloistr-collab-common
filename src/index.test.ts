import { describe, expect, it } from 'vitest';
import * as root from './index.js';
import { RuntimeConfigError } from './config/index.js';

describe('the package root', () => {
  it("exports this package's own RuntimeConfigError, with @cloistr/auth 1 and 2", () => {
    expect(root.RuntimeConfigError).toBe(RuntimeConfigError);
  });
});
