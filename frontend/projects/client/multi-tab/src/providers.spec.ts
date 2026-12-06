import {afterEach, describe, expect, it} from 'vitest';
import {PLATFORM_ID} from '@angular/core';
import {TestBed} from '@angular/core/testing';
import {NG_GO_RPC_CLIENT, NG_GO_RPC_CONFIG} from 'nggorpc';
import {MultiTabRpcClient, provideNgGoRpcMultiTab} from 'nggorpc/multi-tab';

describe('provideNgGoRpcMultiTab', () => {
    afterEach(() => TestBed.resetTestingModule());

    it('provides a MultiTabRpcClient as NG_GO_RPC_CLIENT, with the config', () => {
        const config = {pingInterval: 1000};
        TestBed.configureTestingModule({providers: [provideNgGoRpcMultiTab(config, {channelName: 'nggorpc-provider-test'})]});
        const client = TestBed.inject(NG_GO_RPC_CLIENT);
        expect(client).toBeInstanceOf(MultiTabRpcClient);
        expect(TestBed.inject(MultiTabRpcClient)).toBe(client);
        expect(TestBed.inject(NG_GO_RPC_CONFIG)).toBe(config);
        expect(TestBed.inject(MultiTabRpcClient).role()).toBe('idle');
    });

    it('works without a config, and destroys the client with the injector', () => {
        TestBed.configureTestingModule({providers: [provideNgGoRpcMultiTab()]});
        const client = TestBed.inject(MultiTabRpcClient);
        expect(TestBed.inject(NG_GO_RPC_CONFIG, null)).toBeNull();
        TestBed.resetTestingModule();
        expect((client as unknown as { destroyed: boolean }).destroyed).toBe(true);
    });

    it('is a single-tab client in a server render', () => {
        TestBed.configureTestingModule({providers: [provideNgGoRpcMultiTab(), {provide: PLATFORM_ID, useValue: 'server'}]});
        expect(TestBed.inject(MultiTabRpcClient).role()).toBe('single');
    });

    it('can be switched off', () => {
        TestBed.configureTestingModule({providers: [provideNgGoRpcMultiTab(undefined, {enabled: false})]});
        expect(TestBed.inject(MultiTabRpcClient).role()).toBe('single');
    });
});
