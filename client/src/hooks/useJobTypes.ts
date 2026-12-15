import { useCallback, useEffect, useState } from 'react';

const FALLBACK = ['Painting', 'Cleaning', 'Repair', 'Other'];

// The job-type list (company settings), and adding a new type to it
export function useJobTypes() {
  const [jobTypes, setJobTypes] = useState<string[]>(FALLBACK);

  useEffect(() => {
    let cancelled = false;
    fetch('/api/job-types')
      .then((r) => (r.ok ? r.json() : null))
      .then((result) => {
        if (!cancelled && result?.success && Array.isArray(result.data)) setJobTypes(result.data);
      })
      .catch(() => { /* keep the fallback list */ });
    return () => { cancelled = true; };
  }, []);

  // Returns the stored name (an existing type is matched regardless of case), or an error message
  const addJobType = useCallback(async (name: string): Promise<{ name?: string; error?: string }> => {
    try {
      const response = await fetch('/api/job-types', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name })
      });
      const result = await response.json().catch(() => null);
      if (!response.ok || !result?.success) return { error: result?.error || 'Could not add the job type' };
      setJobTypes(result.data);
      return { name: result.name };
    } catch {
      return { error: 'Could not add the job type' };
    }
  }, []);

  return { jobTypes, addJobType };
}
