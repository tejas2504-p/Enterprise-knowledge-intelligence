import mongoose from 'mongoose';

const isStandaloneTransactionError = (error) => {
  if (!error) return false;
  const message = String(error.message || '');
  return (
    error.code === 20 ||
    error.codeName === 'IllegalOperation' ||
    message.includes('Transaction numbers are only allowed on a replica set member or mongos') ||
    message.includes('Transactions are not supported') ||
    message.includes('Sessions are not supported')
  );
};

export const sessionOptions = (session, extra = {}) => {
  return session ? { ...extra, session } : { ...extra };
};

export const sessionCreate = async (Model, payload, session = null) => {
  if (session) {
    const created = await Model.create([payload], { session });
    return Array.isArray(created) ? created[0] : created;
  }
  return Model.create(payload);
};

/**
 * Execute multi-step database mutations inside a MongoDB ACID transaction when supported,
 * and gracefully fall back to sequential execution with explicit compensation when running
 * against standalone MongoDB or disconnected unit-test mocks.
 */
export const runWithTransaction = async (workFn, compensateFn = null) => {
  const canUseSession =
    mongoose.connection?.readyState === 1 && typeof mongoose.startSession === 'function';

  if (canUseSession) {
    let session = null;
    try {
      session = await mongoose.startSession();
      session.startTransaction();
      const result = await workFn(session);
      await session.commitTransaction();
      return { result, transactional: true };
    } catch (error) {
      if (session) {
        try {
          if (session.inTransaction()) {
            await session.abortTransaction();
          }
        } catch {
          // ignore abort errors
        }
      }

      if (!isStandaloneTransactionError(error)) {
        if (typeof compensateFn === 'function') {
          try {
            await compensateFn(error);
          } catch {
            // keep original error
          }
        }
        throw error;
      }
    } finally {
      if (session) {
        try {
          await session.endSession();
        } catch {
          // ignore endSession errors
        }
      }
    }
  }

  try {
    const result = await workFn(null);
    return { result, transactional: false };
  } catch (error) {
    if (typeof compensateFn === 'function') {
      try {
        await compensateFn(error);
      } catch {
        // preserve primary failure
      }
    }
    throw error;
  }
};
