import { configure } from '@testing-library/react';

// Dialogs, tabs and later steps load on demand (ADR-0072); the first import of one takes longer than
// the default second on a busy machine.
configure({ asyncUtilTimeout: 15_000 });
