import js from '@eslint/js';
import prettier from 'eslint-config-prettier';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
    {
        ignores: ['dist/**', 'node_modules/**', '.claude/**']
    },
    js.configs.recommended,
    {
        files: ['**/*.js', '**/*.mjs', '**/*.ts'],
        languageOptions: {
            ecmaVersion: 2023,
            sourceType: 'module',
            globals: {
                ...globals.node
            }
        },
        rules: {
            'no-unused-vars': ['error', { args: 'none', caughtErrors: 'none' }],
            'no-var': 'error',
            'prefer-const': 'error',
            'prefer-arrow-callback': 'error',
            'one-var': ['error', 'never'],
            eqeqeq: ['error', 'always', { null: 'ignore' }]
        }
    },
    {
        files: ['**/*.ts'],
        extends: [tseslint.configs.recommended],
        rules: {
            // handled by the TypeScript compiler
            'no-undef': 'off',
            'no-unused-vars': 'off',
            '@typescript-eslint/no-unused-vars': ['error', { args: 'none', caughtErrors: 'none' }]
        }
    },
    {
        // A scenario must never learn which build it runs against, so nothing in the suite may
        // reach into an EmailEngine checkout or package: every fact about a build comes from a
        // public protocol or from a fixture committed here
        files: ['src/**/*.ts', 'test/**/*.ts'],
        rules: {
            'no-restricted-imports': [
                'error',
                {
                    patterns: [
                        { group: ['emailengine', 'emailengine/*', '@postalsys/emailengine*'], message: 'The harness is black-box: no EmailEngine code.' },
                        { group: ['**/emailengine/lib/**', '**/emailengine/workers/**'], message: 'The harness is black-box: no EmailEngine code.' }
                    ]
                }
            ]
        }
    },
    prettier
);
