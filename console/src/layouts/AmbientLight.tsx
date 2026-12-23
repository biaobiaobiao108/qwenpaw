import styles from "./index.module.less";

// Static glow: an infinitely pulsing full-viewport radial gradient keeps
// the compositor repainting on every frame for a barely visible effect.
export default function AmbientLight() {
  return <div aria-hidden="true" className={styles.ambientLight} />;
}
