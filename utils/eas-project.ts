import Constants from 'expo-constants';
import { z } from 'zod';

const easProject = z.object({ projectId: z.uuid() });

// The EAS project this bundle was published for. Expo Go reports it in
// easConfig; native builds embed it in the app config.
export function easProjectId() {
  return (
    Constants.easConfig?.projectId ?? easProject.parse(Constants.expoConfig?.extra?.eas).projectId
  );
}
