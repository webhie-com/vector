// In your own app, import from 'vector-framework/graphql'.
import { graphql } from '../../src/graphql';
import { schema } from '../graphql/schema';

export const graphqlApi = graphql({ schema });
