/**
 * Rows the CRM database answers with, limited to the columns the Edge
 * Functions read. Types only: nothing here exists at runtime.
 */

// One row of find_duplicate_patients.
export type DuplicatePatient = {
  id: string;
  name_kanji?: string | null;
  status?: string | null;
};
