/**
 * One retry for the database calls of the form endpoint, with a check that
 * tells a duplicate-key answer on the retry apart from a real failure.
 */

export const DB_RETRY_DELAY_MS = 700;
export type DbRetryResult = {
  error?: unknown | null;
  data?: unknown;
};
export type DuplicateInsertRecovery<T extends DbRetryResult> = {
  knownId: string;
  verifyExisting: () => PromiseLike<T>;
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function safeError(error: unknown) {
  if (!error) return null;
  if (error instanceof Error) return { message: error.message };
  if (typeof error === "object") {
    const value = error as { message?: unknown; code?: unknown };
    return {
      message: typeof value.message === "string"
        ? value.message
        : String(error),
      code: typeof value.code === "string" ? value.code : undefined,
    };
  }
  return { message: String(error) };
}

export function isUniqueViolation(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const value = error as { code?: unknown; message?: unknown };
  const message = typeof value.message === "string" ? value.message : "";
  return value.code === "23505" ||
    message.includes("duplicate") ||
    message.includes("unique");
}

export async function verifyDuplicateRecovery<T extends DbRetryResult>(
  label: string,
  context: Record<string, string | null>,
  duplicateInsertRecovery: DuplicateInsertRecovery<T>,
): Promise<T> {
  try {
    const first = await duplicateInsertRecovery.verifyExisting();
    if (!first.error) return first;
    console.warn(`${label} duplicate recovery verification failed; retrying once`, {
      ...context,
      known_id: duplicateInsertRecovery.knownId,
      error: safeError(first.error),
    });
  } catch (error) {
    console.warn(`${label} duplicate recovery verification threw; retrying once`, {
      ...context,
      known_id: duplicateInsertRecovery.knownId,
      error: safeError(error),
    });
  }

  await sleep(DB_RETRY_DELAY_MS);
  return duplicateInsertRecovery.verifyExisting();
}

export async function withSingleDbRetry<T extends DbRetryResult>(
  label: string,
  context: Record<string, string | null>,
  operation: () => PromiseLike<T>,
  duplicateInsertRecovery?: DuplicateInsertRecovery<T>,
): Promise<T> {
  let firstWasUniqueViolation = false;
  try {
    const first = await operation();
    if (!first.error) return first;
    firstWasUniqueViolation = isUniqueViolation(first.error);
    if (firstWasUniqueViolation && duplicateInsertRecovery) {
      return first;
    }
    console.warn(`${label} failed; retrying once`, {
      ...context,
      error: safeError(first.error),
    });
  } catch (error) {
    console.warn(`${label} threw; retrying once`, {
      ...context,
      error: safeError(error),
    });
  }

  await sleep(DB_RETRY_DELAY_MS);

  try {
    const second = await operation();
    if (second.error) {
      if (
        duplicateInsertRecovery &&
        !firstWasUniqueViolation &&
        isUniqueViolation(second.error)
      ) {
        const verified = await verifyDuplicateRecovery(
          label,
          context,
          duplicateInsertRecovery,
        );
        if (!verified.error && verified.data) {
          console.warn(`${label} retry duplicate matched known id`, {
            ...context,
            known_id: duplicateInsertRecovery.knownId,
          });
          return { ...second, data: verified.data, error: null } as T;
        }
        console.warn(`${label} duplicate recovery verification failed`, {
          ...context,
          known_id: duplicateInsertRecovery.knownId,
          error: safeError(verified.error),
        });
      }
      console.warn(`${label} retry failed`, {
        ...context,
        error: safeError(second.error),
      });
    }
    return second;
  } catch (error) {
    console.warn(`${label} retry threw`, {
      ...context,
      error: safeError(error),
    });
    throw error;
  }
}
