// QuickPaymentModal.tsx
// Payment-method picker for quick receipts: same methods as the POS, but no Lay-buy.
import React from 'react';
import styles from './PaymentMethodModal.module.css'; // reuses the existing modal look

export const QUICK_PAYMENT_METHODS = ['Cash', 'Swiped', 'Orange Money', 'MyZaka', 'Pay2Cell', 'Ewallet', 'Other'];

interface QuickPaymentModalProps {
  selected?: string; // currently chosen method, highlighted
  onSelect: (method: string) => void;
  onClose: () => void;
}

const QuickPaymentModal: React.FC<QuickPaymentModalProps> = ({ selected, onSelect, onClose }) => {
  return (
    <div className={styles.overlay} onClick={onClose}>
      <div className={styles.modal} onClick={(e) => e.stopPropagation()}>
        <h3 className={styles.title}>How did the customer pay?</h3>
        <div className={styles.options}>
          {QUICK_PAYMENT_METHODS.map((method) => (
            <button
              key={method}
              type="button"
              className={styles.optionButton}
              style={selected === method ? { outline: '2px solid #2563eb' } : undefined}
              onClick={() => onSelect(method)}
            >
              {method}
            </button>
          ))}
        </div>
        <button type="button" className={styles.cancelButton} onClick={onClose}>
          Cancel
        </button>
      </div>
    </div>
  );
};

export default QuickPaymentModal;