import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      // Mesuré : 95 % lignes/instructions, 89,6 % branches, 97 % fonctions. Seuils un peu en dessous pour ne pas casser sur du bruit.
      thresholds: { statements: 93, lines: 93, functions: 95, branches: 87 },
    },
  },
});
