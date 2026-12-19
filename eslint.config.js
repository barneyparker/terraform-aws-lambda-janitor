import js from '@eslint/js'
import prettier from 'eslint-config-prettier/flat'
import jsdoc from 'eslint-plugin-jsdoc'
import globals from 'globals'

export default [
  {
    ignores: ['.husky/_/**', '.terraform/**', 'node_modules/**'],
  },
  js.configs.recommended,
  jsdoc.configs['flat/recommended'],
  {
    files: ['**/*.{js,mjs}'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: {
        ...globals.node,
      },
    },
    rules: {
      curly: ['error', 'all'],
      eqeqeq: ['error', 'always'],
      'no-unused-vars': 'error',
      'no-var': 'error',
      'one-var': ['error', 'never'],
      'prefer-const': 'error',
      'require-await': 'error',
      'jsdoc/reject-any-type': 'error',
      'jsdoc/tag-lines': [
        'warn',
        'always',
        {
          count: 0,
          startLines: 1,
          applyToEndTag: false,
        },
      ],
      'jsdoc/ts-no-empty-object-type': 'error',
    },
  },
  prettier,
]
