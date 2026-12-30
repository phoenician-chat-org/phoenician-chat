import assert from 'node:assert/strict';

export function codedError(ErrorClass, code, message) {
  return (error) => {
    assert.deepEqual(
      { class: error.constructor, code: error.code, message: error.message },
      { class: ErrorClass, code, message },
    );
    return true;
  };
}
