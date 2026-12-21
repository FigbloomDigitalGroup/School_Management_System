import { Button } from "../ui/Button";
import { Modal } from "../ui/Modal";
import { TwoStepCard } from "./TwoStepCard";

/**
 * The two-step verification card in a window, for the roles that have no "My account" page (platform and organisation administrators):
 * their account menu opens this, so they can turn two-step on or off where the server makes it optional.
 */
export function TwoStepModal({ onClose }: { onClose: () => void }) {
  return (
    <Modal open onClose={onClose} eyebrow="My account" title="Two-step verification" width={520} actions={<Button onClick={onClose}>Close</Button>}>
      <TwoStepCard />
    </Modal>
  );
}
