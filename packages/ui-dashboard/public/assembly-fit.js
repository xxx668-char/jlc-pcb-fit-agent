import { Box3, Triangle } from 'three';

// Preview only. A triangle-box intersection is evidence of contact with the
// STL surface, not a solid-containment test or a measured component envelope.
export function surfaceContacts(parts, positions) {
  const triangle = new Triangle();
  const extent = new Box3();
  const boxes = parts.map((part) => new Box3().setFromObject(part));
  const contacts = new Set();
  if (boxes.length * positions.count > 36_000_000) return null;
  for (let i = 0; i < positions.count; i += 3) {
    triangle.a.fromBufferAttribute(positions, i);
    triangle.b.fromBufferAttribute(positions, i + 1);
    triangle.c.fromBufferAttribute(positions, i + 2);
    extent.setFromPoints([triangle.a, triangle.b, triangle.c]);
    for (let j = 0; j < boxes.length; j++) {
      if (!contacts.has(parts[j]) && extent.intersectsBox(boxes[j]) && boxes[j].intersectsTriangle(triangle)) {
        contacts.add(parts[j]);
      }
    }
    if (contacts.size === parts.length) break;
  }
  return [...contacts];
}
