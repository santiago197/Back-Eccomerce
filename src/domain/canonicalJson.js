// JSON canónico: claves de objetos ordenadas recursivamente, sin espacios.
// Dos pedidos semánticamente iguales (otro orden de claves, otra indentación) producen el mismo texto.
export function canonicalJson(value) {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .filter((k) => value[k] !== undefined)
        .map((k) => [k, sortKeys(value[k])]),
    );
  }
  return value;
}
