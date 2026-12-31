import { next } from '@lga/config/eslint/next';

const config = [
  ...next(),
  {
    files: ['src/**/*.tsx'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: "CallExpression[callee.name='dynamic'][arguments.length=1]",
          message:
            'Give dynamic() a `loading` component or `ssr: false`: without one, loading it replaces the whole page with its skeleton (ADR-0072).',
        },
      ],
    },
  },
  {
    // Playwright fixtures receive a `use` callback; it is not React's `use` hook.
    files: ['e2e/**/*.ts'],
    rules: { 'react-hooks/rules-of-hooks': 'off' },
  },
];

export default config;
