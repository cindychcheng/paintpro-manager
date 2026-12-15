import React, { useEffect, useId, useState } from 'react';

interface PropertyAddressInputProps {
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  className?: string;
}

// Optional property address, with suggestions from addresses used on earlier estimates
const PropertyAddressInput: React.FC<PropertyAddressInputProps> = ({ value, onChange, disabled, className }) => {
  const listId = useId();
  const [suggestions, setSuggestions] = useState<string[]>([]);

  useEffect(() => {
    if (disabled) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const response = await fetch(`/api/property-addresses?q=${encodeURIComponent(value.trim())}`, { signal: controller.signal });
        if (!response.ok) return;
        const result = await response.json();
        if (result.success && Array.isArray(result.data)) {
          setSuggestions(result.data.filter((s: string) => s !== value));
        }
      } catch {
        // Suggestions are optional; ignore failures
      }
    }, 250);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [value, disabled]);

  return (
    <div>
      <label htmlFor={`${listId}-input`} className="block text-sm font-medium text-gray-700 mb-2">
        Property address <span className="text-gray-400 font-normal">(optional)</span>
      </label>
      <input
        id={`${listId}-input`}
        type="text"
        list={listId}
        maxLength={300}
        autoComplete="off"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        disabled={disabled}
        readOnly={disabled}
        placeholder="e.g., Unit 1201, 123 Main Street, Vancouver"
        className={className || 'w-full border border-gray-300 rounded-lg px-3 py-2 focus:ring-2 focus:ring-blue-500 focus:border-blue-500 disabled:bg-gray-100 disabled:text-gray-500'}
      />
      <datalist id={listId}>
        {suggestions.map((s) => <option key={s} value={s} />)}
      </datalist>
      <p className="text-xs text-gray-500 mt-1">
        Printed in the PDF's job address. Leave empty to use the client's job address.
      </p>
    </div>
  );
};

export default PropertyAddressInput;
